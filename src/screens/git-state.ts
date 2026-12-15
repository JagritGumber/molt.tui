// Pure git log parser, commit graph builder, formatters, and navigation helpers for the Git screen

import { fg, style } from "../tui/ansi.ts";

export type GitView = "log" | "status" | "branches" | "tags" | "stash" | "remotes" | "prs" | "diff";

export const GIT_VIEWS: readonly GitView[] = [
  "log",
  "status",
  "branches",
  "tags",
  "stash",
  "remotes",
  "prs",
  "diff",
];

export const GIT_FIELD_SEP = "\x1f";

export interface ParsedCommit {
  hash: string;
  parents: string[];
  refs: string;
  subject: string;
  date: string;
  author: string;
}

export interface CommitInfo {
  hash: string;
  refs: string;
  subject: string;
  author: string;
  date: string;
}

export interface CommitGraphResult {
  commits: CommitInfo[];
  logLines: string[];
  logCommitIndices: number[];
}

const BRANCH_COLORS = [
  fg.brightCyan,
  fg.brightMagenta,
  fg.brightGreen,
  fg.brightYellow,
  fg.brightBlue,
  fg.brightRed,
  fg.cyan,
  fg.magenta,
];

export function parseGitLogOutput(raw: string, fieldSep = GIT_FIELD_SEP): ParsedCommit[] {
  if (!raw.trim()) return [];
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [hash, parents, refs, subject, date, author] = line.split(fieldSep);
      return {
        hash: hash || "",
        parents: (parents || "").split(" ").filter(Boolean),
        refs: refs || "",
        subject: subject || "",
        date: date || "",
        author: author || "",
      };
    });
}

export function filterCommits(commits: readonly ParsedCommit[], query: string): ParsedCommit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...commits];
  return commits.filter(
    (c) =>
      c.subject.toLowerCase().includes(q) ||
      c.author.toLowerCase().includes(q) ||
      c.hash.toLowerCase().includes(q) ||
      c.refs.toLowerCase().includes(q),
  );
}

export function buildCommitGraph(parsed: readonly ParsedCommit[]): CommitGraphResult {
  if (parsed.length === 0) {
    return { commits: [], logLines: ["(no commits)"], logCommitIndices: [] };
  }

  const commits: CommitInfo[] = parsed.map((c) => ({
    hash: c.hash,
    refs: c.refs,
    subject: c.subject,
    author: c.author,
    date: c.date,
  }));

  const lanes: string[] = [];
  const laneColors: string[] = [];
  let colorIdx = 0;
  const nextColor = () => BRANCH_COLORS[colorIdx++ % BRANCH_COLORS.length]!;
  const getLaneColor = (col: number) => laneColors[col] || fg.gray;

  const logLines: string[] = [];
  const logCommitIndices: number[] = [];

  for (const commit of parsed) {
    let col = lanes.indexOf(commit.hash);
    if (col === -1) {
      col = lanes.indexOf("");
      if (col === -1) {
        col = lanes.length;
        lanes.push("");
        laneColors.push("");
      }
      lanes[col] = commit.hash;
      laneColors[col] = nextColor();
    }

    const myColor = getLaneColor(col);
    let commitRow = "";
    for (let i = 0; i < lanes.length; i++) {
      if (i === col) commitRow += `${myColor}●${style.reset}`;
      else if (lanes[i]) commitRow += `${getLaneColor(i)}│${style.reset}`;
      else commitRow += " ";
      commitRow += " ";
    }

    const hashStr = `${fg.yellow}${commit.hash}${style.reset}`;
    const refStr = commit.refs ? ` ${fg.brightGreen}${style.bold}(${commit.refs})${style.reset}` : "";
    const subjStr = `${fg.white}${commit.subject}${style.reset}`;
    const dateStr = ` ${fg.gray}${commit.date}${style.reset}`;
    const authorStr = ` ${fg.brightBlue}${commit.author}${style.reset}`;

    logCommitIndices.push(logLines.length);
    logLines.push(`${commitRow}${hashStr}${refStr} ${subjStr}${dateStr}${authorStr}`);

    const prevLanes = [...lanes];
    if (commit.parents.length === 0) {
      lanes[col] = "";
    } else {
      lanes[col] = commit.parents[0] || "";
      for (let p = 1; p < commit.parents.length; p++) {
        const ph = commit.parents[p]!;
        if (lanes.includes(ph)) continue;
        const free = lanes.indexOf("");
        if (free !== -1 && free !== col) {
          lanes[free] = ph;
          laneColors[free] = nextColor();
        } else {
          lanes.push(ph);
          laneColors.push(nextColor());
        }
      }
    }

    if (commit.parents.length > 1) {
      const mergeTargets: number[] = [];
      for (let p = 1; p < commit.parents.length; p++) {
        const ph = commit.parents[p]!;
        const lane = lanes.indexOf(ph);
        if (lane !== -1 && lane !== col) mergeTargets.push(lane);
      }
      if (mergeTargets.length > 0) {
        const maxL = Math.max(prevLanes.length, lanes.length);
        const minM = Math.min(col, ...mergeTargets);
        const maxM = Math.max(col, ...mergeTargets);
        let connRow = "";
        for (let i = 0; i < maxL; i++) {
          const isActive = i < lanes.length && lanes[i] !== "";
          if (i === col) connRow += `${myColor}├${style.reset}`;
          else if (mergeTargets.includes(i)) connRow += `${getLaneColor(i)}╮${style.reset}`;
          else if (i > minM && i < maxM) {
            if (isActive && i !== col) connRow += `${getLaneColor(i)}┼${style.reset}`;
            else connRow += `${myColor}─${style.reset}`;
          } else if (isActive) connRow += `${getLaneColor(i)}│${style.reset}`;
          else connRow += " ";
          connRow += " ";
        }
        logLines.push(connRow);
      }
    }
  }

  return { commits, logLines, logCommitIndices };
}

export function isPlaceholderLine(line: string | undefined): boolean {
  if (!line) return true;
  const trimmed = line.trim();
  return trimmed.length === 0 || (trimmed.startsWith("(") && trimmed.endsWith(")"));
}

export function extractStatusPath(line: string | undefined): string | null {
  if (isPlaceholderLine(line)) return null;
  const raw = line!.slice(3).trim();
  if (!raw) return null;
  // Handle rename syntax: "old -> new"
  const arrowIdx = raw.lastIndexOf(" -> ");
  const path = arrowIdx >= 0 ? raw.slice(arrowIdx + 4).trim() : raw;
  return path.replace(/^"|"$/g, "") || null;
}

export function extractPrimaryBranchRef(refs: string): string | null {
  if (!refs.trim()) return null;
  const first = refs.split(",")[0]?.trim() || "";
  const cleaned = first.replace(/^HEAD -> /, "").trim();
  if (!cleaned || cleaned.startsWith("tag:")) return null;
  return cleaned;
}

export function colorStatusLine(line: string): string {
  if (isPlaceholderLine(line)) return `${fg.gray}${line}${style.reset}`;
  const code = line.slice(0, 2);
  const file = line.slice(3);
  if (code.includes("M")) return `${fg.brightYellow}M${style.reset}  ${fg.white}${file}${style.reset}`;
  if (code.includes("A") || code.includes("?")) {
    return `${fg.brightGreen}${code.trim()}${style.reset}  ${fg.white}${file}${style.reset}`;
  }
  if (code.includes("D")) return `${fg.brightRed}D${style.reset}  ${fg.white}${file}${style.reset}`;
  if (code.includes("R")) return `${fg.brightMagenta}R${style.reset}  ${fg.white}${file}${style.reset}`;
  return `${fg.gray}${line}${style.reset}`;
}

export function colorDiffLine(line: string): string {
  if (line.startsWith("+") && !line.startsWith("+++")) return `${fg.brightGreen}${line}${style.reset}`;
  if (line.startsWith("-") && !line.startsWith("---")) return `${fg.brightRed}${line}${style.reset}`;
  if (line.startsWith("@@")) return `${fg.brightCyan}${line}${style.reset}`;
  if (
    line.startsWith("diff ") ||
    line.startsWith("index ") ||
    line.startsWith("commit ") ||
    line.startsWith("Comparing ")
  ) {
    return `${fg.brightMagenta}${style.bold}${line}${style.reset}`;
  }
  if (line.startsWith("Author:") || line.startsWith("Date:")) return `${fg.brightYellow}${line}${style.reset}`;
  return `${fg.gray}${line}${style.reset}`;
}

export function cycleGitView(current: GitView, reverse = false): GitView {
  const idx = GIT_VIEWS.indexOf(current);
  const delta = reverse ? -1 : 1;
  return GIT_VIEWS[(idx + delta + GIT_VIEWS.length) % GIT_VIEWS.length]!;
}

export function clampGitSelection(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, index));
}

export function computeGitPageJump(rows: number): number {
  return Math.max(1, rows - 8);
}
