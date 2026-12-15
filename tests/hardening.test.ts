import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createAgent } from "../src/agents/personality.ts";
import {
  dedupeTrends,
  fetchHNTrends,
  parseBirdNewsOutput,
} from "../src/agents/trend-scraper.ts";
import { createAgentScreen } from "../src/screens/create-agent.ts";
import { dashboardScreen } from "../src/screens/dashboard.ts";
import { editAgentScreen } from "../src/screens/edit-agent.ts";
import { feedScreen } from "../src/screens/feed.ts";
import { generateScreen } from "../src/screens/generate.ts";
import { postScreen } from "../src/screens/post.ts";
import { settingsScreen } from "../src/screens/settings.ts";
import { App, type Screen } from "../src/tui/app.ts";
import type { KeyEvent } from "../src/tui/input.ts";
import { loadConfig, saveConfig } from "../src/utils/config.ts";
import {
  buildClipboardScript,
  buildToastScript,
  sanitizePsText,
} from "../src/utils/notify.ts";

function key(name: string, opts: Partial<KeyEvent> = {}): KeyEvent {
  return {
    name,
    raw: opts.raw ?? name,
    ctrl: opts.ctrl ?? false,
    shift: opts.shift ?? false,
    alt: opts.alt ?? false,
  };
}

describe("App resize and navigation lifecycle", () => {
  test("handleResize schedules full clear and render", () => {
    const localApp = new App();
    expect(localApp.hasPendingFullClear()).toBe(false);

    localApp.handleResize();
    expect(localApp.hasPendingFullClear()).toBe(true);
    expect(localApp.hasPendingRender()).toBe(true);
  });

  test("navigate and back invoke onLeave and onEnter in order", () => {
    const localApp = new App();
    const events: string[] = [];

    const s1: Screen = {
      name: "one",
      render() {},
      onKey() {},
      onEnter() { events.push("enter:one"); },
      onLeave() { events.push("leave:one"); },
    };
    const s2: Screen = {
      name: "two",
      render() {},
      onKey() {},
      onEnter() { events.push("enter:two"); },
      onLeave() { events.push("leave:two"); },
    };

    localApp.register(s1);
    localApp.register(s2);

    localApp.navigate("one");
    localApp.navigate("two");
    expect(localApp.getActiveScreenName()).toBe("two");
    localApp.back();
    expect(localApp.getActiveScreenName()).toBe("one");
    expect(events).toEqual([
      "enter:one",
      "leave:one",
      "enter:two",
      "leave:two",
      "enter:one",
    ]);
  });
});

describe("screen small-terminal safety and stale async cancellation", () => {
  let prevHome: string | undefined;
  let tempHome: string;
  let origWrite: typeof process.stdout.write;
  let origCols: number | undefined;
  let origRows: number | undefined;
  let origFetch: typeof globalThis.fetch;

  beforeEach(() => {
    prevHome = process.env.MOLTUI_HOME;
    tempHome = mkdtempSync(join(tmpdir(), "moltui-hardening-"));
    process.env.MOLTUI_HOME = tempHome;
    origWrite = process.stdout.write;
    origCols = process.stdout.columns;
    origRows = process.stdout.rows;
    origFetch = globalThis.fetch;
    process.stdout.write = (() => true) as unknown as typeof process.stdout.write;
  });

  afterEach(() => {
    feedScreen.onLeave?.();
    generateScreen.onLeave?.();
    postScreen.onLeave?.();
    process.stdout.write = origWrite;
    globalThis.fetch = origFetch;
    Object.defineProperty(process.stdout, "columns", { value: origCols, configurable: true });
    Object.defineProperty(process.stdout, "rows", { value: origRows, configurable: true });
    delete (globalThis as any).__selectedAgentId;
    delete (globalThis as any).__pendingPost;
    if (prevHome === undefined) delete process.env.MOLTUI_HOME;
    else process.env.MOLTUI_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
  });

  test("screens render safely on tiny terminals and ignore Ctrl/Alt dashboard shortcuts", () => {
    Object.defineProperty(process.stdout, "columns", { value: 8, configurable: true });
    Object.defineProperty(process.stdout, "rows", { value: 6, configurable: true });

    expect(() => {
      dashboardScreen.render();
      dashboardScreen.onKey(key("g", { ctrl: true }));
      dashboardScreen.onKey(key("s", { alt: true }));
    }).not.toThrow();

    // settingsScreen and createAgentScreen work even if render runs before onEnter
    expect(() => settingsScreen.render()).not.toThrow();
    expect(() => createAgentScreen.render()).not.toThrow();

    // editAgentScreen clears stale fields when agent does not exist
    const agent = createAgent({
      name: "Alpha",
      tone: "direct",
      topics: ["AI"],
      style: "concise",
      bio: "test",
      constraints: "",
      submolts: ["s/tech"],
      moltbookAgentId: "",
    });
    (globalThis as any).__selectedAgentId = agent.id;
    editAgentScreen.onEnter?.();
    expect(() => editAgentScreen.render()).not.toThrow();

    (globalThis as any).__selectedAgentId = "missing-agent-id";
    editAgentScreen.onEnter?.();
    expect(() => {
      editAgentScreen.render();
      editAgentScreen.onKey(key("a"));
    }).not.toThrow();
  });

  test("feedScreen ignores stale fetch results after onLeave", async () => {
    const cfg = loadConfig();
    saveConfig({ ...cfg, moltbookApiKey: "moltbook_test" });

    let rejectFetch!: (err: Error) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((_, reject) => {
        rejectFetch = reject;
      })) as unknown as typeof fetch;

    feedScreen.onEnter?.();
    feedScreen.onLeave?.();

    // Rejecting the abandoned fetch must not crash or leave error state dangling
    rejectFetch(new Error("aborted after leave"));
    await new Promise((r) => setTimeout(r, 15));
    expect(() => feedScreen.render()).not.toThrow();
  });

  test("generateScreen cancels in-flight generation cleanly on Escape or leave", async () => {
    const cfg = loadConfig();
    saveConfig({ ...cfg, zaiApiKey: "zai_test" });
    createAgent({
      name: "BuilderBot",
      tone: "concise",
      topics: ["Rust"],
      style: "short",
      bio: "ships CLIs",
      constraints: "",
      submolts: ["s/tech"],
      moltbookAgentId: "",
    });

    let resolveFetch!: (res: Response) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      })) as unknown as typeof fetch;

    generateScreen.onEnter?.();
    generateScreen.onKey(key("return")); // select-agent -> input-topic
    generateScreen.onKey(key("return")); // input-topic -> generating
    expect(generateScreen.statusHint).toContain("generating");

    // User backs out while request is in flight
    generateScreen.onKey(key("escape"));
    expect(generateScreen.statusHint).toContain("select agent");

    // Late resolution must not hijack phase back to preview
    resolveFetch(
      new Response(JSON.stringify({ choices: [{ message: { content: "late post" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    expect(generateScreen.statusHint).toContain("select agent");
  });

  test("postScreen ignores stale publish errors after onLeave", async () => {
    const cfg = loadConfig();
    saveConfig({ ...cfg, moltbookApiKey: "moltbook_test" });
    (globalThis as any).__pendingPost = {
      title: "Fast CLI",
      content: "Cut startup from 4s to 200ms",
      agentId: "a1",
      submolts: ["tech"],
    };

    let rejectFetch!: (err: Error) => void;
    globalThis.fetch = (() =>
      new Promise<Response>((_, reject) => {
        rejectFetch = reject;
      })) as unknown as typeof fetch;

    postScreen.onEnter?.();
    postScreen.onKey(key("return")); // select-submolt -> confirm
    postScreen.onKey(key("y"));      // confirm -> posting
    expect(postScreen.statusHint).toContain("posting");

    postScreen.onLeave?.();
    rejectFetch(new Error("network drop"));
    await new Promise((r) => setTimeout(r, 15));
    // Phase stays untouched instead of transitioning to error/done after leave
    expect(postScreen.statusHint).toContain("posting");
  });
});

describe("trend-scraper hardening", () => {
  test("fetchHNTrends survives partial item failures and filters low-score items", async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/topstories.json")) {
        return new Response(JSON.stringify([101, 102, 103, 104]), { status: 200 });
      }
      if (url.endsWith("/101.json")) {
        return new Response(JSON.stringify({ title: "Rust 1.85 released", score: 420 }), { status: 200 });
      }
      if (url.endsWith("/102.json")) {
        throw new Error("socket reset");
      }
      if (url.endsWith("/103.json")) {
        return new Response(JSON.stringify({ title: "Low score story", score: 12 }), { status: 200 });
      }
      return new Response("upstream error", { status: 502 });
    }) as unknown as typeof fetch;

    const items = await fetchHNTrends(4, { fetchFn: fakeFetch, timeoutMs: 2000 });
    expect(items.length).toBe(1);
    expect(items[0]!.title).toBe("Rust 1.85 released");
    expect(items[0]!.url).toBe("https://news.ycombinator.com/item?id=101");
  });

  test("fetchHNTrends returns empty array on non-OK topstories or zero limit", async () => {
    const failingFetch = (async () => new Response("err", { status: 503 })) as unknown as typeof fetch;
    expect(await fetchHNTrends(5, { fetchFn: failingFetch })).toEqual([]);
    expect(await fetchHNTrends(0, { fetchFn: failingFetch })).toEqual([]);
  });

  test("parseBirdNewsOutput and dedupeTrends normalize numbering and duplicates", () => {
    const parsed = parseBirdNewsOutput(
      "1. AI coding agents hit 50ms latency\nshort\n2.   Rust linker speeds up builds by 40%  ",
      1000,
    );
    expect(parsed.length).toBe(2);
    expect(parsed[0]!.title).toBe("AI coding agents hit 50ms latency");
    expect(parsed[1]!.title).toBe("Rust linker speeds up builds by 40%");

    const deduped = dedupeTrends([
      { source: "hn", title: "  AI coding agents hit 50ms latency ", score: 200, fetchedAt: 1 },
      { source: "x", title: "ai coding agents hit 50ms latency extra suffix", score: 0, fetchedAt: 2 },
      { source: "hn", title: "SQLite WAL benchmark results", score: 150, fetchedAt: 3 },
    ]);
    expect(deduped.length).toBe(2);
  });
});

describe("notify PowerShell escaping helpers", () => {
  test("sanitizes single quotes, newlines, control chars, and enforces toast limits", () => {
    expect(sanitizePsText("it's\nready\x00!")).toBe("it''s ready!");
    const toast = buildToastScript("O'Brien\nAlert", "x".repeat(250));
    expect(toast).toContain("O''Brien Alert");
    expect(toast).not.toContain("\n");
    expect(toast).toContain(`'${"x".repeat(200)}'`);

    const clip = buildClipboardScript("hello 'world'\x00");
    expect(clip).toBe("Set-Clipboard -Value 'hello ''world'''");
  });
});
