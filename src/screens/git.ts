// Git screen - git dashboard (log graph, status, branches, tags, stash, remotes, PRs, diff)
// Uses `git` and `gh` CLIs via execFileSync (no shell interpolation)

import { execFileSync } from "child_process";
import { bg, cursor, fg, getTermSize, style, write } from "../tui/ansi.ts";
import { app, type Screen } from "../tui/app.ts";
import { drawHR } from "../tui/components.ts";
import type { KeyEvent } from "../tui/input.ts";
import {
  buildCommitGraph,
  clampGitSelection,
  colorDiffLine,
  colorStatusLine,
  computeGitPageJump,
  cycleGitView,
  extractPrimaryBranchRef,
  extractStatusPath,
  filterCommits,
  GIT_FIELD_SEP,
  isPlaceholderLine,
  parseGitLogOutput,
  type CommitInfo,
  type GitView,
} from "./git-state.ts";

let view: GitView = "log";
let prevView: GitView = "log";
const cwd = process.cwd();
let scrollOffset = 0;
let selectedIndex = 0;

// Search / input mode
let inputMode: "none" | "search" | "branch-name" | "branch-rename" | "tag-name" | "remote-add" | "reset" = "none";
let renameOldBranch = "";
let inputValue = "";
let searchFilter = "";

// Commit comparison
let compareHash = "";

// Cached data
let logLines: string[] = [];
let logCommitIndices: number[] = [];
let statusLines: string[] = [];
let branchLines: string[] = [];
let tagLines: string[] = [];
let stashLines: string[] = [];
let remoteLines: string[] = [];
let prLines: string[] = [];
let diffLines: string[] = [];
let currentBranch = "";
let repoName = "";
let commits: CommitInfo[] = [];

let muteMerges = false;

function runCmd(bin: "git" | "gh", args: string[], timeout = 10000): string {
  try {
    return execFileSync(bin, args, { cwd, encoding: "utf-8", timeout, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return "";
  }
}

function runAction(bin: "git" | "gh", args: string[], timeout = 15000): string {
  try {
    return execFileSync(bin, args, { cwd, encoding: "utf-8", timeout, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (err: unknown) {
    const e = err as { stderr?: string | Buffer; message?: string };
    const stderr = typeof e.stderr === "string" ? e.stderr : e.stderr?.toString("utf-8") || "";
    return stderr.trim() || e.message?.slice(0, 80) || "failed";
  }
}

function clampSelectionForActiveView() {
  selectedIndex = clampGitSelection(selectedIndex, getCount());
}

function refresh() {
  currentBranch = runCmd("git", ["branch", "--show-current"]);
  const topLevel = runCmd("git", ["rev-parse", "--show-toplevel"]);
  repoName = topLevel.split("/").pop() || "";
  switch (view) {
    case "log":
      loadLog();
      break;
    case "status":
      loadStatus();
      break;
    case "branches":
      loadBranches();
      break;
    case "tags":
      loadTags();
      break;
    case "stash":
      loadStash();
      break;
    case "remotes":
      loadRemotes();
      break;
    case "prs":
      loadPRs();
      break;
    case "diff":
      loadDiff();
      break;
  }
  clampSelectionForActiveView();
}

// ── Loaders ──

function loadLog() {
  const args = ["log", "--all"];
  if (muteMerges) args.push("--no-merges");
  args.push("--format=%h%x1f%p%x1f%D%x1f%s%x1f%cr%x1f%an", "-80");
  const raw = runCmd("git", args);
  const parsed = filterCommits(parseGitLogOutput(raw, GIT_FIELD_SEP), searchFilter);
  const graph = buildCommitGraph(parsed);
  commits = graph.commits;
  logLines = graph.logLines;
  logCommitIndices = graph.logCommitIndices;
  selectedIndex = clampGitSelection(selectedIndex, commits.length);
}

function loadStatus() {
  const raw = runCmd("git", ["status", "--short"]);
  statusLines = raw ? raw.split("\n") : ["(clean working tree)"];
  selectedIndex = clampGitSelection(selectedIndex, statusLines.length);
}

function loadBranches() {
  const raw = runCmd("git", [
    "branch",
    "--sort=-committerdate",
    "--format=%(HEAD)|%(refname:short)|%(committerdate:relative)|%(subject)",
  ]);
  branchLines = raw ? raw.split("\n").slice(0, 40) : ["(no branches)"];
  selectedIndex = clampGitSelection(selectedIndex, branchLines.length);
}

function loadTags() {
  const raw = runCmd("git", [
    "tag",
    "--sort=-creatordate",
    "--format=%(refname:short)|%(creatordate:relative)|%(subject)",
    "-n",
  ]);
  tagLines = raw ? raw.split("\n").slice(0, 30) : ["(no tags)"];
  selectedIndex = clampGitSelection(selectedIndex, tagLines.length);
}

function loadStash() {
  const raw = runCmd("git", ["stash", "list", "--format=%gd|%gs|%cr"]);
  stashLines = raw ? raw.split("\n") : ["(no stashes)"];
  selectedIndex = clampGitSelection(selectedIndex, stashLines.length);
}

function loadRemotes() {
  const raw = runCmd("git", ["remote", "-v"]);
  const fetchLines = raw ? raw.split("\n").filter((l) => l.includes("(fetch)")) : [];
  remoteLines = fetchLines.length > 0 ? fetchLines : ["(no remotes)"];
  selectedIndex = clampGitSelection(selectedIndex, remoteLines.length);
}

function loadPRs() {
  const raw = runCmd("gh", [
    "pr",
    "list",
    "--limit",
    "20",
    "--json",
    "number,title,state,headRefName,author",
    "--template",
    '{{range .}}#{{.number}} {{.state}} {{.headRefName}} {{.title}} ({{.author.login}}){{"\\n"}}{{end}}',
  ]);
  prLines = raw ? raw.split("\n").filter(Boolean) : ["(no PRs or gh not authenticated)"];
  selectedIndex = clampGitSelection(selectedIndex, prLines.length);
}

function loadCommitDiff(ref: string) {
  const stat = runCmd("git", ["show", ref, "--stat", "--no-color"]);
  const full = runCmd("git", ["show", ref, "--no-color"]);
  diffLines = [...(stat ? stat.split("\n") : []), "", ...(full ? full.split("\n").slice(0, 300) : ["(empty)"])];
}

function loadComparisonDiff(hash1: string, hash2: string) {
  const range = `${hash1}..${hash2}`;
  const stat = runCmd("git", ["diff", range, "--stat", "--no-color"]);
  const full = runCmd("git", ["diff", range, "--no-color"]);
  diffLines = [
    `Comparing ${range}`,
    "",
    ...(stat ? stat.split("\n") : []),
    "",
    ...(full ? full.split("\n").slice(0, 300) : ["(no diff)"]),
  ];
}

function loadDiff() {
  const stat = runCmd("git", ["diff", "--stat"]);
  const full = runCmd("git", ["diff", "--no-color"]);
  diffLines = stat ? [...stat.split("\n"), "", ...full.split("\n").slice(0, 300)] : ["(no changes)"];
}

// ── Rendering ──

function renderTabs(row: number) {
  const tabs: { key: string; label: string; v: GitView }[] = [
    { key: "1", label: "Log", v: "log" },
    { key: "2", label: "Status", v: "status" },
    { key: "3", label: "Branch", v: "branches" },
    { key: "4", label: "Tags", v: "tags" },
    { key: "5", label: "Stash", v: "stash" },
    { key: "6", label: "Remote", v: "remotes" },
    { key: "7", label: "PRs", v: "prs" },
    { key: "8", label: "Diff", v: "diff" },
  ];
  cursor.to(row, 3);
  write(
    tabs
      .map((t) => {
        const active = view === t.v;
        return active
          ? `${bg.rgb(40, 40, 70)}${fg.brightCyan}${style.bold} ${t.key}:${t.label} ${style.reset}`
          : `${fg.gray} ${t.key}:${t.label} ${style.reset}`;
      })
      .join("") + "\x1b[K",
  );
}

function getLines(): string[] {
  switch (view) {
    case "log":
      return logLines;
    case "status":
      return statusLines;
    case "branches":
      return branchLines;
    case "tags":
      return tagLines;
    case "stash":
      return stashLines;
    case "remotes":
      return remoteLines;
    case "prs":
      return prLines;
    case "diff":
      return diffLines;
  }
}

function getCount(): number {
  switch (view) {
    case "log":
      return commits.length;
    case "status":
      return statusLines.length;
    case "branches":
      return branchLines.length;
    case "tags":
      return tagLines.length;
    case "stash":
      return stashLines.length;
    case "remotes":
      return remoteLines.length;
    case "prs":
      return prLines.length;
    case "diff":
      return 0;
  }
}

function renderLine(line: string, isSelected: boolean, w: number) {
  const sel = isSelected ? `${bg.rgb(30, 30, 50)}${fg.brightCyan}❯${style.reset}${bg.rgb(30, 30, 50)}` : " ";
  const end = isSelected ? `${style.reset}\x1b[K` : "\x1b[K";
  const clean = line.replace(/[\n\r]/g, "").slice(0, Math.max(1, w));

  if (view === "log") {
    write(`${sel}${clean}${end}`);
    return;
  }
  if (view === "status") {
    write(`${sel}${colorStatusLine(clean)}${end}`);
    return;
  }
  if (view === "diff") {
    write(` ${colorDiffLine(clean)}\x1b[K`);
    return;
  }

  if (view === "branches") {
    if (isPlaceholderLine(clean)) {
      write(`${sel}${fg.gray}${clean}${style.reset}${end}`);
      return;
    }
    const parts = clean.split("|");
    const isCur = parts[0]?.trim() === "*";
    const name = parts[1] || "";
    const date = parts[2] || "";
    const subj = (parts[3] || "").slice(0, 35);
    const bc = isCur ? `${fg.brightCyan}${style.bold}` : fg.white;
    const m = isCur ? "●" : " ";
    write(`${sel}${bc}${m} ${name.padEnd(22)}${style.reset} ${fg.gray}${date.padEnd(16)}${fg.white}${subj}${style.reset}${end}`);
    return;
  }
  if (view === "tags") {
    if (isPlaceholderLine(clean)) {
      write(`${sel}${fg.gray}${clean}${style.reset}${end}`);
      return;
    }
    const parts = clean.split("|");
    const name = parts[0] || "";
    const date = parts[1] || "";
    const msg = (parts[2] || "").slice(0, 35);
    write(`${sel}${fg.brightYellow}# ${name.padEnd(20)}${style.reset} ${fg.gray}${date.padEnd(16)}${fg.white}${msg}${style.reset}${end}`);
    return;
  }
  if (view === "stash") {
    if (isPlaceholderLine(clean)) {
      write(`${sel}${fg.gray}${clean}${style.reset}${end}`);
      return;
    }
    const parts = clean.split("|");
    const ref = parts[0] || "";
    const msg = parts[1] || "";
    const date = parts[2] || "";
    write(`${sel}${fg.brightMagenta}${ref.padEnd(12)}${style.reset} ${fg.white}${msg.slice(0, 35).padEnd(35)}${style.reset} ${fg.gray}${date}${style.reset}${end}`);
    return;
  }
  if (view === "remotes") {
    if (isPlaceholderLine(clean)) {
      write(`${sel}${fg.gray}${clean}${style.reset}${end}`);
      return;
    }
    const parts = clean.split(/\s+/);
    const name = parts[0] || "";
    const url = parts[1] || "";
    write(`${sel}${fg.brightCyan}${name.padEnd(12)}${style.reset} ${fg.white}${url}${style.reset}${end}`);
    return;
  }
  if (view === "prs") {
    let colored = `${fg.white}${clean}${style.reset}`;
    if (clean.includes("OPEN")) colored = clean.replace("OPEN", `${fg.brightGreen}OPEN${style.reset}`);
    else if (clean.includes("MERGED")) colored = clean.replace("MERGED", `${fg.brightMagenta}MERGED${style.reset}`);
    else if (clean.includes("CLOSED")) colored = clean.replace("CLOSED", `${fg.brightRed}CLOSED${style.reset}`);
    write(`${sel}${colored}${end}`);
    return;
  }
  write(`${sel}${fg.white}${clean}${style.reset}${end}`);
}

function renderContent() {
  const { rows, cols } = getTermSize();
  const w = Math.max(10, cols - 6);
  const inputH = inputMode !== "none" ? 2 : 0;
  const maxLines = Math.max(1, rows - 8 - inputH);
  const lines = getLines();
  const selectable = view !== "diff";

  const maxScroll = Math.max(0, lines.length - maxLines);
  scrollOffset = Math.max(0, Math.min(scrollOffset, maxScroll));

  let hlLine = -1;
  if (view === "log" && selectedIndex < logCommitIndices.length) {
    hlLine = logCommitIndices[selectedIndex]!;
  } else if (selectable && lines.length > 0) {
    hlLine = clampGitSelection(selectedIndex, lines.length);
  }

  if (hlLine >= 0) {
    if (hlLine < scrollOffset) scrollOffset = hlLine;
    if (hlLine >= scrollOffset + maxLines) scrollOffset = hlLine - maxLines + 1;
  }

  for (let i = 0; i < maxLines; i++) {
    const idx = scrollOffset + i;
    cursor.to(6 + i, 3);
    if (idx >= lines.length) {
      write("\x1b[K");
      continue;
    }
    renderLine(lines[idx]!, selectable && idx === hlLine, w);
  }

  if (inputMode !== "none") {
    const labels: Record<string, string> = {
      search: "Search",
      "branch-name": "New branch name",
      "branch-rename": "Rename to",
      "tag-name": "Tag name",
      "remote-add": "Remote (name url)",
      reset: "Reset mode (soft/mixed/hard)",
    };
    cursor.to(Math.max(6, rows - 4 - inputH + 1), 3);
    write(
      `${bg.rgb(30, 30, 50)}${fg.brightCyan}${labels[inputMode] || ""}: ${fg.brightWhite}${inputValue}█${style.reset}\x1b[K`,
    );
  }

  cursor.to(Math.max(7, rows - 3), 3);
  const infos: Record<GitView, string> = {
    log: `${fg.brightCyan}enter${fg.white} diff  ${fg.brightCyan}b${fg.white} checkout  ${fg.brightCyan}c${fg.white} cherry-pick  ${fg.brightCyan}v${fg.white} revert  ${fg.brightCyan}/${fg.white} search  ${fg.brightCyan}C${fg.white} compare  ${fg.brightCyan}M${fg.white} ${muteMerges ? "show" : "mute"} merges  ${fg.brightCyan}n${fg.white} branch here${style.reset}`,
    status: `${fg.brightCyan}a${fg.white} stage  ${fg.brightCyan}u${fg.white} unstage  ${fg.brightCyan}s${fg.white} stage all  ${fg.brightCyan}f${fg.white} fetch  ${fg.brightCyan}p${fg.white} pull  ${fg.brightCyan}P${fg.white} push  ${fg.brightCyan}S${fg.white} stash  ${fg.brightCyan}R${fg.white} reset${style.reset}`,
    branches: `${fg.brightCyan}enter${fg.white} checkout  ${fg.brightCyan}n${fg.white} new  ${fg.brightCyan}R${fg.white} rename  ${fg.brightCyan}D${fg.white} delete  ${fg.brightCyan}m${fg.white} merge  ${fg.brightCyan}e${fg.white} rebase${style.reset}`,
    tags: `${fg.brightCyan}n${fg.white} new tag  ${fg.brightCyan}D${fg.white} delete  ${fg.brightCyan}P${fg.white} push tag${style.reset}`,
    stash: `${fg.brightCyan}a${fg.white} apply  ${fg.brightCyan}p${fg.white} pop  ${fg.brightCyan}D${fg.white} drop${style.reset}`,
    remotes: `${fg.brightCyan}n${fg.white} add  ${fg.brightCyan}D${fg.white} remove  ${fg.brightCyan}f${fg.white} fetch${style.reset}`,
    prs: `${fg.brightCyan}enter${fg.white} checkout PR${style.reset}`,
    diff: `${fg.gray}scroll j/k · pgup/pgdn · esc back${style.reset}`,
  };
  write(`${infos[view]}\x1b[K`);

  if (searchFilter && view === "log") {
    cursor.to(Math.max(8, rows - 2), 3);
    write(`${fg.yellow}filter: "${searchFilter}" ${fg.gray}(/ to clear)${style.reset}\x1b[K`);
  }
}

function switchView(nextView: GitView) {
  view = nextView;
  scrollOffset = 0;
  selectedIndex = 0;
  refresh();
  app.requestRender();
}

// ── Screen ──

export const gitScreen: Screen = {
  name: "git",
  get handlesTextInput() {
    return inputMode !== "none";
  },
  statusHint: "1-8/Tab tabs • j/k select • enter action • r refresh • esc back",

  onEnter() {
    view = "log";
    scrollOffset = 0;
    selectedIndex = 0;
    inputMode = "none";
    inputValue = "";
    searchFilter = "";
    compareHash = "";
    refresh();
  },

  render() {
    const { cols } = getTermSize();
    cursor.to(3, 3);
    write(`${fg.brightCyan}${style.bold}Git${style.reset} ${fg.gray}${repoName}${style.reset} ${fg.brightGreen}${currentBranch}${style.reset}\x1b[K`);
    drawHR(4, 3, Math.max(0, Math.min(cols - 6, 70)));
    renderTabs(5);
    renderContent();
  },

  onKey(key: KeyEvent) {
    // Input mode takes priority
    if (inputMode !== "none") {
      if (key.name === "return") {
        const val = inputValue.trim();

        if (inputMode === "search") {
          searchFilter = val;
          loadLog();
        } else if (inputMode === "branch-name" && val) {
          const c = commits[selectedIndex];
          const ref = c ? c.hash : "HEAD";
          const r = runAction("git", ["checkout", "-b", val, ref]);
          app.flash(r.split("\n")[0] || `Created ${val}`);
          refresh();
        } else if (inputMode === "branch-rename" && val && renameOldBranch) {
          const r = runAction("git", ["branch", "-m", renameOldBranch, val]);
          app.flash(r.split("\n")[0] || `Renamed -> ${val}`);
          renameOldBranch = "";
          loadBranches();
          refresh();
        } else if (inputMode === "tag-name" && val) {
          const c = commits[selectedIndex];
          const ref = c ? c.hash : "HEAD";
          const r = runAction("git", ["tag", val, ref]);
          app.flash(r.split("\n")[0] || `Tagged ${val}`);
          loadTags();
        } else if (inputMode === "remote-add" && val) {
          const [name, url] = val.split(/\s+/);
          if (name && url) {
            const r = runAction("git", ["remote", "add", name, url]);
            app.flash(r || `Added ${name}`);
            loadRemotes();
          } else {
            app.flash("Use: <name> <url>");
          }
        } else if (inputMode === "reset" && val) {
          if (["soft", "mixed", "hard"].includes(val)) {
            const r = runAction("git", ["reset", `--${val}`, "HEAD~1"]);
            app.flash(r.split("\n")[0] || `Reset --${val}`);
            refresh();
          } else {
            app.flash("Use: soft, mixed, or hard");
          }
        }
        inputMode = "none";
        inputValue = "";
        app.requestRender();
        return;
      }
      if (key.name === "escape") {
        inputMode = "none";
        inputValue = "";
        app.requestRender();
        return;
      }
      if (key.name === "backspace") {
        inputValue = inputValue.slice(0, -1);
        app.requestRender();
        return;
      }
      if (!key.ctrl && key.name.length === 1) {
        inputValue += key.name;
        app.requestRender();
        return;
      }
      return;
    }

    // Escape works on every view
    if (key.name === "escape") {
      if (view === "diff") {
        view = prevView;
        scrollOffset = 0;
        refresh();
        app.requestRender();
      } else {
        app.back();
      }
      return;
    }

    const max = getCount();
    const pageJump = computeGitPageJump(getTermSize().rows);

    // Tab switching
    if (key.name === "1") { switchView("log"); return; }
    if (key.name === "2") { switchView("status"); return; }
    if (key.name === "3") { switchView("branches"); return; }
    if (key.name === "4") { switchView("tags"); return; }
    if (key.name === "5") { switchView("stash"); return; }
    if (key.name === "6") { switchView("remotes"); return; }
    if (key.name === "7") { switchView("prs"); return; }
    if (key.name === "8") { switchView("diff"); return; }
    if (key.name === "tab") { switchView(cycleGitView(view, key.shift)); return; }

    // Movement
    if (key.name === "j" || key.name === "down") {
      if (view === "diff") scrollOffset++;
      else selectedIndex = clampGitSelection(selectedIndex + 1, max);
      app.requestRender();
      return;
    }
    if (key.name === "k" || key.name === "up") {
      if (view === "diff") scrollOffset = Math.max(0, scrollOffset - 1);
      else selectedIndex = clampGitSelection(selectedIndex - 1, max);
      app.requestRender();
      return;
    }
    if (key.name === "pagedown") {
      if (view === "diff") scrollOffset += pageJump;
      else selectedIndex = clampGitSelection(selectedIndex + pageJump, max);
      app.requestRender();
      return;
    }
    if (key.name === "pageup") {
      if (view === "diff") scrollOffset = Math.max(0, scrollOffset - pageJump);
      else selectedIndex = clampGitSelection(selectedIndex - pageJump, max);
      app.requestRender();
      return;
    }
    if (key.name === "home" || key.name === "g") {
      if (view === "diff") scrollOffset = 0;
      else selectedIndex = 0;
      app.requestRender();
      return;
    }
    if (key.name === "end" || key.name === "G") {
      if (view === "diff") scrollOffset = Math.max(0, diffLines.length - 1);
      else selectedIndex = clampGitSelection(max - 1, max);
      app.requestRender();
      return;
    }
    if (key.name === "r") {
      refresh();
      app.requestRender();
      app.flash("Refreshed");
      return;
    }

    // View-specific actions
    if (view === "log") {
      const c = commits[selectedIndex];
      if (key.name === "return" && c) {
        loadCommitDiff(c.hash);
        prevView = "log";
        view = "diff";
        scrollOffset = 0;
        app.requestRender();
      } else if (key.name === "b" && c?.refs) {
        const branch = extractPrimaryBranchRef(c.refs);
        if (branch && branch !== currentBranch) {
          app.flash(runAction("git", ["checkout", branch]).split("\n")[0] || `-> ${branch}`);
          refresh();
          app.requestRender();
        }
      } else if (key.name === "c" && c) {
        app.flash(runAction("git", ["cherry-pick", c.hash]).split("\n")[0] || `Cherry-picked ${c.hash}`);
        refresh();
        app.requestRender();
      } else if (key.name === "v" && c) {
        app.flash(runAction("git", ["revert", "--no-edit", c.hash]).split("\n")[0] || `Reverted ${c.hash}`);
        refresh();
        app.requestRender();
      } else if (key.name === "n") {
        inputMode = "branch-name";
        inputValue = "";
        app.requestRender();
      } else if (key.name === "/") {
        if (searchFilter) {
          searchFilter = "";
          loadLog();
          app.requestRender();
        } else {
          inputMode = "search";
          inputValue = "";
          app.requestRender();
        }
      } else if (key.name === "M") {
        muteMerges = !muteMerges;
        loadLog();
        app.requestRender();
        app.flash(muteMerges ? "Merge commits hidden" : "Merge commits shown");
      } else if (key.name === "C" && c) {
        if (!compareHash) {
          compareHash = c.hash;
          app.flash(`Compare from ${c.hash}: select target and press C`);
        } else {
          loadComparisonDiff(compareHash, c.hash);
          compareHash = "";
          prevView = "log";
          view = "diff";
          scrollOffset = 0;
          app.requestRender();
        }
      }
    } else if (view === "status") {
      const file = extractStatusPath(statusLines[selectedIndex]);
      if (key.name === "a" && file) {
        runAction("git", ["add", "--", file]);
        app.flash(`Staged ${file}`);
        loadStatus();
        app.requestRender();
      } else if (key.name === "u" && file) {
        runAction("git", ["restore", "--staged", "--", file]);
        app.flash(`Unstaged ${file}`);
        loadStatus();
        app.requestRender();
      } else if (key.name === "s") {
        runAction("git", ["add", "-A"]);
        app.flash("Staged all");
        loadStatus();
        app.requestRender();
      } else if (key.name === "f") {
        app.flash(runAction("git", ["fetch", "--all", "--prune"]).split("\n")[0] || "Fetched");
        refresh();
        app.requestRender();
      } else if (key.name === "p") {
        app.flash(runAction("git", ["pull"]).split("\n")[0] || "Pulled");
        refresh();
        app.requestRender();
      } else if (key.name === "P") {
        app.flash(runAction("git", ["push"]).split("\n")[0] || "Pushed");
        refresh();
        app.requestRender();
      } else if (key.name === "S") {
        app.flash(runAction("git", ["stash", "push", "-m", "stash from molt.tui"]).split("\n")[0] || "Stashed");
        loadStatus();
        app.requestRender();
      } else if (key.name === "R") {
        inputMode = "reset";
        inputValue = "";
        app.requestRender();
      } else if (key.name === "return" && file) {
        const raw = runCmd("git", ["diff", "--no-color", "--", file]);
        diffLines = raw ? raw.split("\n") : ["(no changes)"];
        prevView = "status";
        view = "diff";
        scrollOffset = 0;
        app.requestRender();
      }
    } else if (view === "branches") {
      const line = branchLines[selectedIndex];
      const branch = isPlaceholderLine(line) ? "" : line!.split("|")[1]?.trim() || "";
      if (key.name === "return" && branch && branch !== currentBranch) {
        app.flash(runAction("git", ["checkout", branch]).split("\n")[0] || `-> ${branch}`);
        refresh();
        app.requestRender();
      } else if (key.name === "n") {
        inputMode = "branch-name";
        inputValue = "";
        app.requestRender();
      } else if (key.name === "D" && branch && branch !== currentBranch) {
        app.flash(runAction("git", ["branch", "-d", branch]).split("\n")[0] || `Deleted ${branch}`);
        loadBranches();
        app.requestRender();
      } else if (key.name === "m" && branch && branch !== currentBranch) {
        app.flash(runAction("git", ["merge", branch]).split("\n")[0] || `Merged ${branch}`);
        refresh();
        app.requestRender();
      } else if (key.name === "e" && branch && branch !== currentBranch) {
        app.flash(runAction("git", ["rebase", branch]).split("\n")[0] || `Rebased onto ${branch}`);
        refresh();
        app.requestRender();
      } else if (key.name === "R" && branch) {
        renameOldBranch = branch;
        inputMode = "branch-rename";
        inputValue = "";
        app.requestRender();
      }
    } else if (view === "tags") {
      const line = tagLines[selectedIndex];
      const tag = isPlaceholderLine(line) ? "" : line!.split("|")[0]?.trim() || "";
      if (key.name === "n") {
        inputMode = "tag-name";
        inputValue = "";
        app.requestRender();
      } else if (key.name === "D" && tag) {
        app.flash(runAction("git", ["tag", "-d", tag]).split("\n")[0] || `Deleted tag ${tag}`);
        loadTags();
        app.requestRender();
      } else if (key.name === "P" && tag) {
        app.flash(runAction("git", ["push", "origin", tag]).split("\n")[0] || `Pushed tag ${tag}`);
        app.requestRender();
      } else if (key.name === "return" && tag) {
        loadCommitDiff(tag);
        prevView = "tags";
        view = "diff";
        scrollOffset = 0;
        app.requestRender();
      }
    } else if (view === "stash") {
      const line = stashLines[selectedIndex];
      const ref = isPlaceholderLine(line) ? "" : line!.split("|")[0]?.trim() || "";
      if (key.name === "a" && ref) {
        app.flash(runAction("git", ["stash", "apply", ref]).split("\n")[0] || `Applied ${ref}`);
        refresh();
        app.requestRender();
      } else if (key.name === "p" && ref) {
        app.flash(runAction("git", ["stash", "pop", ref]).split("\n")[0] || `Popped ${ref}`);
        loadStash();
        loadStatus();
        app.requestRender();
      } else if (key.name === "D" && ref) {
        app.flash(runAction("git", ["stash", "drop", ref]).split("\n")[0] || `Dropped ${ref}`);
        loadStash();
        app.requestRender();
      } else if (key.name === "return" && ref) {
        loadCommitDiff(ref);
        prevView = "stash";
        view = "diff";
        scrollOffset = 0;
        app.requestRender();
      }
    } else if (view === "remotes") {
      const line = remoteLines[selectedIndex];
      const remote = isPlaceholderLine(line) ? "" : line!.split(/\s+/)[0]?.trim() || "";
      if (key.name === "n") {
        inputMode = "remote-add";
        inputValue = "";
        app.requestRender();
      } else if (key.name === "D" && remote) {
        app.flash(runAction("git", ["remote", "remove", remote]).split("\n")[0] || `Removed ${remote}`);
        loadRemotes();
        app.requestRender();
      } else if (key.name === "f" && remote) {
        app.flash(runAction("git", ["fetch", remote, "--prune"]).split("\n")[0] || `Fetched ${remote}`);
        app.requestRender();
      }
    } else if (view === "prs") {
      const line = prLines[selectedIndex];
      const m = isPlaceholderLine(line) ? null : line!.match(/^#(\d+)/);
      if (key.name === "return" && m) {
        app.flash(runAction("gh", ["pr", "checkout", m[1]!]).split("\n")[0] || `-> PR #${m[1]}`);
        refresh();
        app.requestRender();
      }
    }
  },
};
