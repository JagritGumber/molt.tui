// Feed screen - browse Moltbook posts

import { app, type Screen } from "../tui/app.ts";
import { cursor, fg, style, write, getTermSize } from "../tui/ansi.ts";
import { drawHR, drawSpinner, badge } from "../tui/components.ts";
import { MoltbookClient, type MoltbookPost } from "../clients/moltbook.ts";
import { loadConfig } from "../utils/config.ts";
import type { KeyEvent } from "../tui/input.ts";
import { clampIndex, computeViewportOffset, moveListSelection } from "../tui/navigation.ts";

let posts: MoltbookPost[] = [];
let selectedPost = 0;
let loading = false;
let error = "";
let scrollOffset = 0;
let active = false;
let fetchToken = 0;

async function fetchPosts() {
  const token = ++fetchToken;
  const config = loadConfig();
  if (!config.moltbookApiKey) {
    loading = false;
    error = "Moltbook API key not configured";
    app.requestRender();
    return;
  }

  loading = true;
  error = "";
  app.requestRender();

  try {
    const client = new MoltbookClient(config.moltbookApiKey);
    const result = await client.getFeed("hot", 25);
    if (!active || token !== fetchToken) return;
    posts = Array.isArray(result) ? result : (result?.posts || result?.data || []);
    selectedPost = clampIndex(selectedPost, posts.length);
    scrollOffset = computeViewportOffset(selectedPost, scrollOffset, Math.max(1, Math.floor((getTermSize().rows - 7) / 4)), posts.length);
  } catch (err: any) {
    if (!active || token !== fetchToken) return;
    error = err?.message || "Failed to fetch posts";
    posts = [];
    selectedPost = 0;
    scrollOffset = 0;
  }

  if (!active || token !== fetchToken) return;
  loading = false;
  app.requestRender();
}

export const feedScreen: Screen = {
  name: "feed",
  statusHint: "↑↓ navigate • r refresh • esc back",

  onEnter() {
    active = true;
    fetchToken++;
    posts = [];
    selectedPost = 0;
    scrollOffset = 0;
    loading = false;
    error = "";
    void fetchPosts();
  },

  onLeave() {
    active = false;
    fetchToken++;
    loading = false;
  },

  render() {
    const { rows, cols } = getTermSize();
    const w = Math.max(12, Math.min(80, cols - 4));

    cursor.to(3, 3);
    write(`${fg.brightCyan}${style.bold}Moltbook Feed${style.reset}  ${fg.gray}(${posts.length} posts)${style.reset}`);
    drawHR(4, 3, w);

    if (loading) {
      drawSpinner(6, 5, "Loading feed...");
      return;
    }

    if (error) {
      cursor.to(6, 5);
      write(`${fg.brightRed}${error}${style.reset}`);
      return;
    }

    if (posts.length === 0) {
      cursor.to(6, 5);
      write(`${fg.gray}No posts found.${style.reset}`);
      return;
    }

    const maxVisible = Math.max(1, Math.floor((rows - 7) / 4));
    selectedPost = clampIndex(selectedPost, posts.length);
    const start = computeViewportOffset(selectedPost, scrollOffset, maxVisible, posts.length);
    scrollOffset = start;

    for (let i = 0; i < maxVisible && start + i < posts.length; i++) {
      const idx = start + i;
      const post = posts[idx]!;
      const row = 5 + i * 4;
      if (row + 2 >= rows - 1) break;
      const isSelected = idx === selectedPost;
      const prefix = isSelected ? `${fg.brightCyan}❯ ` : "  ";
      const titleMax = Math.max(4, w - 4);
      const safeTitle = (post.title || "(untitled)").replace(/\s+/g, " ").slice(0, titleMax);

      cursor.to(row, 3);
      write(`${prefix}${isSelected ? style.bold : ""}${fg.brightWhite}${safeTitle}${style.reset}`);

      cursor.to(row + 1, 5);
      const content = post.content || "";
      const previewMax = Math.max(4, Math.min(w - 8, 120));
      const preview = content.slice(0, previewMax).replace(/\n/g, " ");
      write(`${fg.gray}${preview}${content.length > previewMax ? "…" : ""}${style.reset}`);

      cursor.to(row + 2, 5);
      write(`${badge(post.submolt_name || "general", fg.cyan)}  ${fg.gray}↑${post.upvotes ?? 0}${style.reset}`);
    }
  },

  onKey(key: KeyEvent) {
    if (key.name === "escape") {
      app.back();
      return;
    }
    if (key.name === "r") {
      void fetchPosts();
      return;
    }
    if (posts.length === 0) return;

    const { rows } = getTermSize();
    const maxVisible = Math.max(1, Math.floor((rows - 7) / 4));
    const next = moveListSelection(selectedPost, key, posts.length, maxVisible);
    if (next !== null) {
      selectedPost = next;
      scrollOffset = computeViewportOffset(selectedPost, scrollOffset, maxVisible, posts.length);
      app.requestRender();
    }
  },
};
