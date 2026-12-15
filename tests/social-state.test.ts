import { describe, expect, test } from "bun:test";
import type { AgentPersonality } from "../src/agents/personality.ts";
import type { MoltbookPost } from "../src/clients/moltbook.ts";
import {
  appendActivity,
  clampListIndex,
  clearDraftsOnLeave,
  computeListWindow,
  createInitialSocialState,
  MAX_ACTIVITY_LOG,
  MAX_KARMA_HISTORY,
  MAX_RECENT_TOPICS,
  recordKarma,
  recordRecentTopic,
  reduceSocialKey,
  setFeedPosts,
  setMyPosts,
  syncAgentList,
} from "../src/screens/social-state.ts";
import type { KeyEvent } from "../src/tui/input.ts";

function key(name: string, raw = name, ctrl = false, shift = false, alt = false): KeyEvent {
  return { name, raw, ctrl, shift, alt };
}

const agentA: AgentPersonality = {
  id: "agent-a",
  name: "Alpha",
  tone: "sharp",
  topics: ["rust", "ai"],
  style: "concise",
  bio: "builds tools",
  constraints: "",
  submolts: ["general"],
  moltbookAgentId: "",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const agentB: AgentPersonality = {
  ...agentA,
  id: "agent-b",
  name: "Beta",
  topics: ["sql"],
};

const samplePosts: MoltbookPost[] = Array.from({ length: 12 }, (_, i) => ({
  id: `post-${i + 1}`,
  submolt_name: "general",
  title: `Post ${i + 1}`,
  content: `Body ${i + 1}`,
  author: { name: `author-${i + 1}` },
}));

describe("social state helpers", () => {
  test("syncAgentList picks first agent, preserves active agent, and recovers if deleted", () => {
    let s = createInitialSocialState();
    s = syncAgentList(s, [agentA, agentB]);
    expect(s.activeAgent?.id).toBe("agent-a");
    expect(s.agentSelectIdx).toBe(0);

    // Move active to Beta, then re-sync with swapped order
    s = { ...s, activeAgent: agentB, agentSelectIdx: 1 };
    s = syncAgentList(s, [agentB, agentA]);
    expect(s.activeAgent?.id).toBe("agent-b");
    expect(s.agentSelectIdx).toBe(0);

    // Delete Beta, verify fallback to Alpha
    s = syncAgentList(s, [agentA]);
    expect(s.activeAgent?.id).toBe("agent-a");
    expect(s.agentSelectIdx).toBe(0);

    // Empty agent list clears activeAgent
    s = syncAgentList(s, []);
    expect(s.activeAgent).toBeNull();
    expect(s.agentSelectIdx).toBe(0);
  });

  test("caps activity log, karma history, and recent topics cleanly", () => {
    let s = createInitialSocialState();
    for (let i = 0; i < MAX_ACTIVITY_LOG + 25; i++) {
      s = appendActivity(s, "feed", `entry ${i}`, "ok", "12:00");
    }
    expect(s.activityLog).toHaveLength(MAX_ACTIVITY_LOG);
    expect(s.activityLog[0]?.detail).toBe(`entry ${MAX_ACTIVITY_LOG + 24}`);

    for (let i = 0; i < MAX_KARMA_HISTORY + 10; i++) {
      s = recordKarma(s, i * 2, "12:00");
    }
    expect(s.stats.karmaHistory).toHaveLength(MAX_KARMA_HISTORY);
    expect(s.stats.karmaHistory[0]?.karma).toBe(20);

    for (let i = 0; i < MAX_RECENT_TOPICS + 5; i++) {
      s = recordRecentTopic(s, `Topic-${i}`);
    }
    expect(s.recentPostTopics).toHaveLength(MAX_RECENT_TOPICS);
    expect(s.recentPostTopics[0]).toBe("topic-5");
  });

  test("computeListWindow handles empty, single, middle, and bottom positions safely", () => {
    expect(computeListWindow(0, 0, 5)).toEqual({ visible: 5, scrollStart: 0, pct: 0 });
    expect(computeListWindow(1, 0, 5)).toEqual({ visible: 5, scrollStart: 0, pct: 100 });
    expect(computeListWindow(10, 0, 4)).toEqual({ visible: 4, scrollStart: 0, pct: 0 });
    expect(computeListWindow(10, 5, 4)).toEqual({ visible: 4, scrollStart: 3, pct: 56 });
    expect(computeListWindow(10, 9, 4)).toEqual({ visible: 4, scrollStart: 6, pct: 100 });
    // Tiny visible count clamps to 1
    expect(computeListWindow(10, 4, 0)).toEqual({ visible: 1, scrollStart: 4, pct: 44 });
  });

  test("clamps indices when feed or myPosts shrink", () => {
    let s = setFeedPosts(createInitialSocialState(), samplePosts);
    s = { ...s, feedIdx: 11 };
    s = setFeedPosts(s, samplePosts.slice(0, 3));
    expect(s.feedIdx).toBe(2);

    s = setFeedPosts(s, []);
    expect(s.feedIdx).toBe(0);
    expect(clampListIndex(-5, 0)).toBe(0);
  });

  test("clearDraftsOnLeave clears pending drafts and modal inputs", () => {
    let s = createInitialSocialState();
    s = {
      ...s,
      pendingPost: { title: "Draft Title", content: "Body", submolt: "general" },
      pendingTweet: "draft tweet",
      learningMode: true,
      learningInput: "partial",
      rawThoughtMode: true,
      rawThoughtInput: "idea",
    };
    s = clearDraftsOnLeave(s, "12:34");
    expect(s.pendingPost).toBeNull();
    expect(s.pendingTweet).toBeNull();
    expect(s.learningMode).toBe(false);
    expect(s.learningInput).toBe("");
    expect(s.rawThoughtMode).toBe(false);
    expect(s.rawThoughtInput).toBe("");
    expect(s.activityLog[0]?.detail).toContain("discarded draft on leave");
  });
});

describe("social keyboard reducer state machine", () => {
  test("learning mode takes priority over Y/N approval and saves learning on Return", () => {
    let s = syncAgentList(createInitialSocialState(), [agentA]);
    s = setFeedPosts(s, samplePosts);
    s = {
      ...s,
      pendingPost: { title: "Pending", content: "Body", submolt: "general" },
    };

    // Press T to enter learning mode with context from selected post
    let res = reduceSocialKey(s, key("t"));
    s = res.state;
    expect(s.learningMode).toBe(true);
    expect(s.learningContext).toBe("author-1: Post 1");

    // Typing 'y' in learning mode appends to learningInput instead of approving pendingPost
    res = reduceSocialKey(s, key("y"));
    s = res.state;
    expect(s.learningInput).toBe("y");
    expect(s.pendingPost).not.toBeNull();

    res = reduceSocialKey(s, key("e"));
    res = reduceSocialKey(res.state, key("s"));
    res = reduceSocialKey(res.state, key("backspace", "\x7f"));
    expect(res.state.learningInput).toBe("ye");

    res = reduceSocialKey(res.state, key("return", "\r"));
    expect(res.state.learningMode).toBe(false);
    expect(res.state.learningInput).toBe("");
    expect(res.effects).toContainEqual({
      type: "saveLearning",
      agentId: "agent-a",
      lesson: "ye",
      context: "author-1: Post 1",
    });
  });

  test("raw thought mode captures text, cancels on Escape, and dispatches on Return", () => {
    let s = createInitialSocialState();
    let res = reduceSocialKey(s, key("i"));
    expect(res.state.rawThoughtMode).toBe(true);

    res = reduceSocialKey(res.state, key("h"));
    res = reduceSocialKey(res.state, key("i"));
    res = reduceSocialKey(res.state, key("escape", "\x1b"));
    expect(res.state.rawThoughtMode).toBe(false);
    expect(res.state.rawThoughtInput).toBe("");

    res = reduceSocialKey(res.state, key("i"));
    for (const ch of "ship") res = reduceSocialKey(res.state, key(ch));
    res = reduceSocialKey(res.state, key("return", "\r"));
    expect(res.state.rawThoughtMode).toBe(false);
    expect(res.effects).toContainEqual({ type: "generateFromThought", thought: "ship" });
  });

  test("pending post approval takes precedence over pending tweet approval", () => {
    let s = createInitialSocialState();
    s = {
      ...s,
      pendingPost: { title: "Molt Post", content: "Hello", submolt: "tech" },
      pendingTweet: "Hello X",
    };

    // First Y approves post, leaves tweet intact
    let res = reduceSocialKey(s, key("y"));
    expect(res.state.pendingPost).toBeNull();
    expect(res.state.pendingTweet).toBe("Hello X");
    expect(res.effects).toContainEqual({
      type: "publishPost",
      post: { title: "Molt Post", content: "Hello", submolt: "tech" },
    });

    // Next N discards tweet
    res = reduceSocialKey(res.state, key("n"));
    expect(res.state.pendingTweet).toBeNull();
    expect(res.effects).toContainEqual({
      type: "log",
      action: "tweet",
      detail: "discarded draft",
      status: "pending",
    });
  });

  test("toggling approval mode off discards pending post draft", () => {
    let s = createInitialSocialState();
    s = {
      ...s,
      approvalMode: true,
      pendingPost: { title: "Pending Draft", content: "Body", submolt: "general" },
    };
    const res = reduceSocialKey(s, key("v"));
    expect(res.state.approvalMode).toBe(false);
    expect(res.state.pendingPost).toBeNull();
    expect(res.effects.some((e) => e.type === "log" && e.detail.includes("discarded draft"))).toBe(true);
  });

  test("switching panels via Tab triggers loadMyPosts when empty and switches back cleanly", () => {
    let s = createInitialSocialState();
    let res = reduceSocialKey(s, key("tab", "\t"));
    expect(res.state.view).toBe("myposts");
    expect(res.effects).toContainEqual({ type: "loadMyPosts" });

    // Once myPosts are loaded, switching back and forth does not refetch automatically
    s = setMyPosts(res.state, samplePosts.slice(0, 2));
    res = reduceSocialKey(s, key("tab", "\t"));
    expect(res.state.view).toBe("home");
    res = reduceSocialKey(res.state, key("tab", "\t"));
    expect(res.state.view).toBe("myposts");
    expect(res.effects).not.toContainEqual({ type: "loadMyPosts" });
  });

  test("switching agents cycles roster, clears drafts/topics, and preserves running flag in effect", () => {
    let s = syncAgentList(createInitialSocialState(), [agentA, agentB]);
    s = {
      ...s,
      isRunning: true,
      recentPostTopics: ["rust"],
      pendingPost: { title: "Stale", content: "Body", submolt: "general" },
      pendingTweet: "Stale tweet",
    };

    const res = reduceSocialKey(s, key("a"));
    expect(res.state.activeAgent?.id).toBe("agent-b");
    expect(res.state.agentSelectIdx).toBe(1);
    expect(res.state.recentPostTopics).toEqual([]);
    expect(res.state.pendingPost).toBeNull();
    expect(res.state.pendingTweet).toBeNull();
    expect(res.effects).toContainEqual({ type: "switchAgent", nextIdx: 1, wasRunning: true });
  });

  test("supports list pagination (j/k, pageup/pagedown, home/end) and activity log scrolling ([/])", () => {
    let s = setFeedPosts(createInitialSocialState(), samplePosts);
    for (let i = 0; i < 6; i++) s = appendActivity(s, "home", `log ${i}`, "ok", "12:00");

    // Feed list navigation
    let res = reduceSocialKey(s, key("pagedown", ""), 4);
    expect(res.state.feedIdx).toBe(4);
    res = reduceSocialKey(res.state, key("end", ""), 4);
    expect(res.state.feedIdx).toBe(11);
    res = reduceSocialKey(res.state, key("down", ""), 4);
    expect(res.state.feedIdx).toBe(11);
    res = reduceSocialKey(res.state, key("pageup", ""), 4);
    expect(res.state.feedIdx).toBe(7);
    res = reduceSocialKey(res.state, key("home", ""), 4);
    expect(res.state.feedIdx).toBe(0);
    res = reduceSocialKey(res.state, key("up", ""), 4);
    expect(res.state.feedIdx).toBe(0);

    // Activity log scroll
    res = reduceSocialKey(res.state, key("]"));
    expect(res.state.activityScroll).toBe(1);
    res = reduceSocialKey(res.state, key("["));
    expect(res.state.activityScroll).toBe(0);
    res = reduceSocialKey(res.state, key("["));
    expect(res.state.activityScroll).toBe(0);
  });
});
