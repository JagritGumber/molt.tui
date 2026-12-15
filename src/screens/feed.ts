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

async function fetchPosts() {
  const config = loadConfig();
  if (!config.moltbookApiKey) {
    error = "Moltbook API key not configured";
    return;
  }

  loading = true;
  error = "";
  app.requestRender();

  try {
    const client = new MoltbookClient(config.moltbookApiKey);
    const result = await client.getFeed("hot", 25);
    posts = Array.isArray(result) ? result : (result?.posts || result?.data || []);
    selectedPost = clampIndex(selectedPost, posts.length);
    scrollOffset = computeViewportOffset(selectedPost, scrollOffset, Math.max(1, Math.floor((getTermSize().rows - 7) / 4)), posts.length);
  } catch (err: any) {
    error = err.message || "Failed to fetch posts";
    posts = [];
    selectedPost = 0;
    scrollOffset = 0;
  }

  loading = false;
  app.requestRender();
}

export const feedScreen: Screen = {
  name: "feed",
  statusHint: "↑↓ navigate • r refresh • esc back",

  onEnter() {
    posts = [];
    selectedPost = 0;
    scrollOffset = 0;
    fetchPosts();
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
      const isSelected = idx === selectedPost;
      const prefix = isSelected ? `${fg.brightCyan}❯ ` : "  ";

      cursor.to(row, 3);
      write(`${prefix}${isSelected ? style.bold : ""}${fg.brightWhite}${post.title}${style.reset}`);

      cursor.to(row + 1, 5);
      const content = post.content || "";
      const preview = content.slice(0, Math.min(w - 8, 120)).replace(/\n/g, " ");
      write(`${fg.gray}${preview}${content.length > 120 ? "…" : ""}${style.reset}`);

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
      fetchPosts();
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
