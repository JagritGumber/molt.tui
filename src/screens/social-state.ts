// Pure state model, pagination math, and keyboard reducer for the Social screen

import type { AgentPersonality } from "../agents/personality.ts";
import type { MoltbookPost } from "../clients/moltbook.ts";
import type { KeyEvent } from "../tui/input.ts";
import {
  formatActivityDetail,
  getAuthorName,
  type ActivityEntry,
  type ActivityStatus,
  type AgentStats,
} from "./social-logic.ts";

export type SocialView = "home" | "myposts";

export interface HomeData {
  your_account?: { karma?: number; unread_notification_count?: number };
  activity_on_your_posts?: Array<{ post_id: string; post_title: string }>;
  your_direct_messages?: { pending_request_count?: number; unread_message_count?: number };
  posts_from_accounts_you_follow?: MoltbookPost[];
  what_to_do_next?: Array<{ suggestion: string }>;
}

export interface PendingPostDraft {
  title: string;
  content: string;
  submolt: string;
  topicHint?: string;
}

export interface TweetDraft {
  text: string;
  pattern: string;
  topic: string;
  createdAt: number;
}

export interface SocialState {
  view: SocialView;
  agents: AgentPersonality[];
  activeAgent: AgentPersonality | null;
  agentSelectIdx: number;
  activityLog: ActivityEntry[];
  activityScroll: number;
  isRunning: boolean;
  lastCheck: string;
  homeCheckInFlight: boolean;
  homeData: HomeData | null;
  feedPosts: MoltbookPost[];
  feedIdx: number;
  feedLoading: boolean;
  myPosts: MoltbookPost[];
  myPostIdx: number;
  myPostsLoading: boolean;
  learningMode: boolean;
  learningInput: string;
  learningContext: string;
  recentPostTopics: string[];
  stats: AgentStats;
  approvalMode: boolean;
  pendingPost: PendingPostDraft | null;
  tweetQueue: TweetDraft[];
  pendingTweet: string | null;
  twitterReady: boolean;
  rawThoughtMode: boolean;
  rawThoughtInput: string;
}

export type SocialEffect =
  | { type: "render" }
  | { type: "back" }
  | { type: "log"; action: string; detail: string; status?: ActivityStatus }
  | { type: "saveLearning"; agentId: string; lesson: string; context: string }
  | { type: "generateFromThought"; thought: string }
  | { type: "generateFromTrends" }
  | { type: "publishPost"; post: PendingPostDraft }
  | { type: "postTweet"; tweet: string }
  | { type: "copyTweet"; tweet: string }
  | { type: "loadFeed" }
  | { type: "loadMyPosts" }
  | { type: "checkHome" }
  | { type: "toggleAgent" }
  | { type: "triggerPost" }
  | { type: "triggerEngage" }
  | { type: "switchAgent"; nextIdx: number; wasRunning: boolean };

export const MAX_ACTIVITY_LOG = 100;
export const MAX_RECENT_TOPICS = 10;
export const MAX_KARMA_HISTORY = 50;

export function createInitialSocialState(): SocialState {
  return {
    view: "home",
    agents: [],
    activeAgent: null,
    agentSelectIdx: 0,
    activityLog: [],
    activityScroll: 0,
    isRunning: false,
    lastCheck: "",
    homeCheckInFlight: false,
    homeData: null,
    feedPosts: [],
    feedIdx: 0,
    feedLoading: false,
    myPosts: [],
    myPostIdx: 0,
    myPostsLoading: false,
    learningMode: false,
    learningInput: "",
    learningContext: "",
    recentPostTopics: [],
    stats: {
      postsCreated: 0,
      commentsWritten: 0,
      upvotesGiven: 0,
      repliesSent: 0,
      followsMade: 0,
      karmaHistory: [],
    },
    approvalMode: false,
    pendingPost: null,
    tweetQueue: [],
    pendingTweet: null,
    twitterReady: false,
    rawThoughtMode: false,
    rawThoughtInput: "",
  };
}

export function clampListIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(length - 1, index));
}

export function computeListWindow(
  total: number,
  selectedIdx: number,
  visibleCount: number,
): { visible: number; scrollStart: number; pct: number } {
  const visible = Math.max(1, visibleCount);
  if (total <= 0) {
    return { visible, scrollStart: 0, pct: 0 };
  }
  const safeIdx = clampListIndex(selectedIdx, total);
  const maxStart = Math.max(0, total - visible);
  const scrollStart = Math.max(0, Math.min(safeIdx - Math.floor(visible / 2), maxStart));
  const pct = total <= 1 ? 100 : Math.round((safeIdx / (total - 1)) * 100);
  return { visible, scrollStart, pct };
}

export function syncAgentList(state: SocialState, agents: AgentPersonality[]): SocialState {
  if (agents.length === 0) {
    return { ...state, agents: [], activeAgent: null, agentSelectIdx: 0 };
  }
  if (!state.activeAgent) {
    return { ...state, agents: [...agents], activeAgent: agents[0]!, agentSelectIdx: 0 };
  }
  const existingIdx = agents.findIndex((a) => a.id === state.activeAgent!.id);
  if (existingIdx >= 0) {
    return { ...state, agents: [...agents], activeAgent: agents[existingIdx]!, agentSelectIdx: existingIdx };
  }
  // Previously selected agent was deleted; fall back to first available agent
  return { ...state, agents: [...agents], activeAgent: agents[0]!, agentSelectIdx: 0 };
}

export function appendActivity(
  state: SocialState,
  action: string,
  detail: string,
  status: ActivityStatus = "ok",
  time = new Date().toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit" }),
): SocialState {
  const entry: ActivityEntry = {
    time,
    action,
    detail: formatActivityDetail(detail),
    status,
  };
  const nextLog = [entry, ...state.activityLog].slice(0, MAX_ACTIVITY_LOG);
  return {
    ...state,
    activityLog: nextLog,
    activityScroll: clampListIndex(state.activityScroll, nextLog.length),
  };
}

export function recordKarma(state: SocialState, karma: number, time: string): SocialState {
  const nextHistory = [...state.stats.karmaHistory, { time, karma }];
  if (nextHistory.length > MAX_KARMA_HISTORY) {
    nextHistory.splice(0, nextHistory.length - MAX_KARMA_HISTORY);
  }
  return {
    ...state,
    stats: { ...state.stats, karmaHistory: nextHistory },
  };
}

export function recordRecentTopic(state: SocialState, topic: string): SocialState {
  const clean = topic.trim().toLowerCase();
  if (!clean) return state;
  const nextTopics = [...state.recentPostTopics, clean];
  if (nextTopics.length > MAX_RECENT_TOPICS) {
    nextTopics.splice(0, nextTopics.length - MAX_RECENT_TOPICS);
  }
  return { ...state, recentPostTopics: nextTopics };
}

export function setFeedPosts(state: SocialState, posts: MoltbookPost[]): SocialState {
  return {
    ...state,
    feedPosts: posts,
    feedIdx: clampListIndex(state.feedIdx, posts.length),
  };
}

export function setMyPosts(state: SocialState, posts: MoltbookPost[]): SocialState {
  return {
    ...state,
    myPosts: posts,
    myPostIdx: clampListIndex(state.myPostIdx, posts.length),
  };
}

export function clearDraftsOnLeave(state: SocialState, time?: string): SocialState {
  let next = state;
  if (next.pendingPost) {
    next = appendActivity(
      next,
      "post",
      `discarded draft on leave: "${next.pendingPost.title.slice(0, 30)}"`,
      "pending",
      time,
    );
    next = { ...next, pendingPost: null };
  }
  if (next.pendingTweet) {
    next = { ...next, pendingTweet: null };
  }
  if (next.learningMode || next.rawThoughtMode) {
    next = {
      ...next,
      learningMode: false,
      learningInput: "",
      rawThoughtMode: false,
      rawThoughtInput: "",
    };
  }
  return next;
}

function isPrintableInput(key: KeyEvent): boolean {
  return !key.ctrl && Boolean(key.raw) && key.raw.length === 1 && key.raw.charCodeAt(0) >= 32;
}

export function reduceSocialKey(
  state: SocialState,
  key: KeyEvent,
  pageSize = 5,
): { state: SocialState; effects: SocialEffect[] } {
  const step = Math.max(1, pageSize);

  // 1. Learning input mode takes highest priority
  if (state.learningMode) {
    if (key.name === "escape") {
      return {
        state: { ...state, learningMode: false, learningInput: "" },
        effects: [{ type: "render" }],
      };
    }
    if (key.name === "return") {
      const lesson = state.learningInput.trim();
      if (lesson && state.activeAgent) {
        return {
          state: { ...state, learningMode: false, learningInput: "" },
          effects: [
            {
              type: "saveLearning",
              agentId: state.activeAgent.id,
              lesson,
              context: state.learningContext,
            },
            { type: "log", action: "learn", detail: `taught: "${lesson.slice(0, 40)}"` },
            { type: "render" },
          ],
        };
      }
      return {
        state: { ...state, learningMode: false, learningInput: "" },
        effects: [{ type: "render" }],
      };
    }
    if (key.name === "backspace") {
      return {
        state: { ...state, learningInput: state.learningInput.slice(0, -1) },
        effects: [{ type: "render" }],
      };
    }
    if (isPrintableInput(key)) {
      return {
        state: { ...state, learningInput: state.learningInput + key.raw },
        effects: [{ type: "render" }],
      };
    }
    return { state, effects: [] };
  }

  // 2. Raw thought input mode
  if (state.rawThoughtMode) {
    if (key.name === "escape") {
      return {
        state: { ...state, rawThoughtMode: false, rawThoughtInput: "" },
        effects: [{ type: "render" }],
      };
    }
    if (key.name === "return") {
      const thought = state.rawThoughtInput.trim();
      if (thought) {
        return {
          state: { ...state, rawThoughtMode: false, rawThoughtInput: "" },
          effects: [{ type: "generateFromThought", thought }, { type: "render" }],
        };
      }
      return {
        state: { ...state, rawThoughtMode: false, rawThoughtInput: "" },
        effects: [{ type: "render" }],
      };
    }
    if (key.name === "backspace") {
      return {
        state: { ...state, rawThoughtInput: state.rawThoughtInput.slice(0, -1) },
        effects: [{ type: "render" }],
      };
    }
    if (isPrintableInput(key)) {
      return {
        state: { ...state, rawThoughtInput: state.rawThoughtInput + key.raw },
        effects: [{ type: "render" }],
      };
    }
    return { state, effects: [] };
  }

  // 3. Pending post approval (Y/N)
  if (state.pendingPost) {
    if (key.name === "y" || key.name === "Y") {
      const post = state.pendingPost;
      return {
        state: { ...state, pendingPost: null },
        effects: [{ type: "publishPost", post }, { type: "render" }],
      };
    }
    if (key.name === "n" || key.name === "N") {
      const title = state.pendingPost.title.slice(0, 30);
      return {
        state: { ...state, pendingPost: null },
        effects: [
          { type: "log", action: "post", detail: `rejected: "${title}"`, status: "pending" },
          { type: "render" },
        ],
      };
    }
  }

  // 4. Pending tweet approval (Y/N when no pending post)
  if (state.pendingTweet && !state.pendingPost) {
    if (key.name === "y" || key.name === "Y") {
      const tweet = state.pendingTweet;
      return {
        state: { ...state, pendingTweet: null },
        effects: [{ type: "postTweet", tweet }, { type: "render" }],
      };
    }
    if (key.name === "n" || key.name === "N") {
      return {
        state: { ...state, pendingTweet: null },
        effects: [
          { type: "log", action: "tweet", detail: "discarded draft", status: "pending" },
          { type: "render" },
        ],
      };
    }
  }

  // 5. Navigation & action keys
  if (key.name === "escape") {
    return { state, effects: [{ type: "back" }] };
  }

  if (key.name === "tab") {
    if (state.view === "home") {
      const effects: SocialEffect[] = [{ type: "render" }];
      if (state.myPosts.length === 0) effects.unshift({ type: "loadMyPosts" });
      return { state: { ...state, view: "myposts" }, effects };
    }
    return { state: { ...state, view: "home" }, effects: [{ type: "render" }] };
  }

  if (key.name === "s" || key.name === "S") {
    return { state, effects: [{ type: "toggleAgent" }] };
  }

  if (key.name === "p" || key.name === "P") {
    if (!state.activeAgent) return { state, effects: [] };
    return {
      state,
      effects: [
        { type: "log", action: "post", detail: "manual trigger...", status: "pending" },
        { type: "triggerPost" },
      ],
    };
  }

  if (key.name === "e" || key.name === "E") {
    if (!state.activeAgent) return { state, effects: [] };
    return {
      state,
      effects: [
        { type: "log", action: "engage", detail: "manual trigger...", status: "pending" },
        { type: "triggerEngage" },
      ],
    };
  }

  if (key.name === "h" || key.name === "H") {
    if (!state.activeAgent) return { state, effects: [] };
    return { state, effects: [{ type: "checkHome" }, { type: "loadFeed" }] };
  }

  if (key.name === "r" || key.name === "R") {
    return {
      state,
      effects: [state.view === "home" ? { type: "loadFeed" } : { type: "loadMyPosts" }],
    };
  }

  if (key.name === "v" || key.name === "V") {
    const nextApproval = !state.approvalMode;
    const effects: SocialEffect[] = [];
    let nextPending = state.pendingPost;
    if (!nextApproval && nextPending) {
      effects.push({
        type: "log",
        action: "post",
        detail: `discarded draft: "${nextPending.title.slice(0, 30)}"`,
        status: "pending",
      });
      nextPending = null;
    }
    effects.push({
      type: "log",
      action: "agent",
      detail: nextApproval ? "review mode ON: posts need approval" : "review mode OFF: auto-publish",
    });
    effects.push({ type: "render" });
    return {
      state: { ...state, approvalMode: nextApproval, pendingPost: nextPending },
      effects,
    };
  }

  if (key.name === "x" || key.name === "X") {
    return { state, effects: [{ type: "generateFromTrends" }] };
  }

  if (key.name === "i" || key.name === "I") {
    return {
      state: { ...state, rawThoughtMode: true, rawThoughtInput: "" },
      effects: [{ type: "render" }],
    };
  }

  if (key.name === "c" || key.name === "C") {
    if (!state.pendingTweet) return { state, effects: [] };
    return { state, effects: [{ type: "copyTweet", tweet: state.pendingTweet }] };
  }

  if (key.name === "t" || key.name === "T") {
    let context = "";
    if (state.view === "home" && state.feedPosts[state.feedIdx]) {
      const post = state.feedPosts[state.feedIdx]!;
      context = `${getAuthorName(post)}: ${(post.title || "").slice(0, 60)}`;
    } else if (state.view === "myposts" && state.myPosts[state.myPostIdx]) {
      const post = state.myPosts[state.myPostIdx]!;
      context = `my post: ${(post.title || "").slice(0, 60)}`;
    }
    return {
      state: { ...state, learningMode: true, learningInput: "", learningContext: context },
      effects: [{ type: "render" }],
    };
  }

  if (key.name === "a" || key.name === "A") {
    if (state.agents.length <= 1) return { state, effects: [] };
    const nextIdx = (state.agentSelectIdx + 1) % state.agents.length;
    const nextAgent = state.agents[nextIdx]!;
    const effects: SocialEffect[] = [];
    if (state.pendingPost) {
      effects.push({
        type: "log",
        action: "post",
        detail: `discarded draft on agent switch: "${state.pendingPost.title.slice(0, 30)}"`,
        status: "pending",
      });
    }
    effects.push({ type: "switchAgent", nextIdx, wasRunning: state.isRunning });
    return {
      state: {
        ...state,
        agentSelectIdx: nextIdx,
        activeAgent: nextAgent,
        recentPostTopics: [],
        pendingPost: null,
        pendingTweet: null,
      },
      effects,
    };
  }

  // Activity log scroll ([ = newer/up, ] = older/down)
  if (key.name === "[") {
    const nextScroll = clampListIndex(state.activityScroll - 1, state.activityLog.length);
    return { state: { ...state, activityScroll: nextScroll }, effects: [{ type: "render" }] };
  }
  if (key.name === "]") {
    const nextScroll = clampListIndex(state.activityScroll + 1, state.activityLog.length);
    return { state: { ...state, activityScroll: nextScroll }, effects: [{ type: "render" }] };
  }

  // Active post list navigation
  const activeLen = state.view === "home" ? state.feedPosts.length : state.myPosts.length;
  const activeIdx = state.view === "home" ? state.feedIdx : state.myPostIdx;
  let nextIdx: number | null = null;

  if (key.name === "up" || key.name === "k") {
    nextIdx = clampListIndex(activeIdx - 1, activeLen);
  } else if (key.name === "down" || key.name === "j") {
    nextIdx = clampListIndex(activeIdx + 1, activeLen);
  } else if (key.name === "pageup") {
    nextIdx = clampListIndex(activeIdx - step, activeLen);
  } else if (key.name === "pagedown") {
    nextIdx = clampListIndex(activeIdx + step, activeLen);
  } else if (key.name === "home" || key.name === "g") {
    nextIdx = 0;
  } else if (key.name === "end" || key.name === "G") {
    nextIdx = clampListIndex(activeLen - 1, activeLen);
  }

  if (nextIdx !== null) {
    const updated =
      state.view === "home"
        ? { ...state, feedIdx: nextIdx }
        : { ...state, myPostIdx: nextIdx };
    return { state: updated, effects: [{ type: "render" }] };
  }

  return { state, effects: [] };
}
