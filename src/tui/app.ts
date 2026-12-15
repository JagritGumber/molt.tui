// Core TUI application - screen management, navigation, render loop

import { cursor, fg, fitWidth, getTermSize, screen, style, write } from "./ansi.ts";
import { startInput, stopInput, type KeyEvent } from "./input.ts";
import { drawHeader, drawStatusBar } from "./components.ts";
import { isCheatsheetVisible, toggleCheatsheet, drawCheatsheet } from "./cheatsheet.ts";
import { shouldToggleCheatsheet } from "./navigation.ts";

export interface TermSize {
  rows: number;
  cols: number;
}

export const MIN_RENDER_COLS = 10;
export const MIN_RENDER_ROWS = 4;

export function isTerminalTooSmall(size: TermSize): boolean {
  return size.cols < MIN_RENDER_COLS || size.rows < MIN_RENDER_ROWS;
}

export interface Screen {
  name: string;
  render: () => void;
  onKey: (key: KeyEvent) => void;
  onEnter?: () => void;
  onLeave?: () => void;
  onResize?: (size: TermSize) => void;
  statusHint?: string;
  handlesTextInput?: boolean; // if true, q key goes to screen not global quit
}

export class App {
  private screens: Map<string, Screen> = new Map();
  private activeScreen: string = "";
  private history: string[] = [];
  private renderTimer: ReturnType<typeof setInterval> | null = null;
  private needsRender = true;
  private needsFullClear = false;
  private statusMessage = "";
  private statusTimeout: ReturnType<typeof setTimeout> | null = null;
  private resizeListener: (() => void) | null = null;
  private lastTermSize: TermSize = getTermSize();

  getActiveScreenName(): string {
    return this.activeScreen;
  }

  getLastTermSize(): TermSize {
    return { ...this.lastTermSize };
  }

  hasPendingRender(): boolean {
    return this.needsRender;
  }

  hasPendingFullClear(): boolean {
    return this.needsFullClear;
  }

  handleResize(nextSize?: TermSize) {
    const resolved = nextSize
      ? {
          rows: Math.max(1, Math.floor(Number.isFinite(nextSize.rows) ? nextSize.rows : 24)),
          cols: Math.max(1, Math.floor(Number.isFinite(nextSize.cols) ? nextSize.cols : 80)),
        }
      : getTermSize();
    this.lastTermSize = resolved;
    this.needsFullClear = true;
    const s = this.screens.get(this.activeScreen);
    s?.onResize?.({ ...resolved });
    this.requestRender();
  }

  register(s: Screen) {
    this.screens.set(s.name, s);
  }

  navigate(name: string) {
    const prev = this.screens.get(this.activeScreen);
    if (prev) {
      prev.onLeave?.();
      this.history.push(this.activeScreen);
    }
    this.activeScreen = name;
    const next = this.screens.get(name);
    next?.onEnter?.();
    this.needsFullClear = true;
    this.requestRender();
  }

  back() {
    const prev = this.history.pop();
    if (prev) {
      const current = this.screens.get(this.activeScreen);
      current?.onLeave?.();
      this.activeScreen = prev;
      const next = this.screens.get(prev);
      next?.onEnter?.();
      this.needsFullClear = true;
      this.requestRender();
    }
  }

  flash(message: string, durationMs = 3000) {
    this.statusMessage = message;
    if (this.statusTimeout) clearTimeout(this.statusTimeout);
    this.statusTimeout = setTimeout(() => {
      this.statusMessage = "";
      this.requestRender();
    }, durationMs);
    this.requestRender();
  }

  requestRender() {
    this.needsRender = true;
  }

  renderNow() {
    this.render();
  }

  private render() {
    if (!this.needsRender) return;
    this.needsRender = false;

    const size = getTermSize();
    this.lastTermSize = size;

    cursor.hide();
    if (this.needsFullClear) {
      // Nuclear clear for Alacritty/WSL: flip alt buffer to force full reset
      screen.mainBuffer();
      screen.altBuffer();
      this.needsFullClear = false;
    }
    screen.clear();

    if (isTerminalTooSmall(size)) {
      cursor.to(1, 1);
      write(`${fg.yellow}${fitWidth(`Resize >= ${MIN_RENDER_COLS}x${MIN_RENDER_ROWS}`, size.cols)}${style.reset}`);
      if (size.rows >= 2) {
        cursor.to(2, 1);
        write(`${fg.gray}${fitWidth(`${size.cols}x${size.rows}`, size.cols)}${style.reset}`);
      }
      return;
    }

    drawHeader();

    const s = this.screens.get(this.activeScreen);
    if (s) {
      s.render();
      drawCheatsheet(this.activeScreen);
      const hint = s.statusHint || "↑↓ navigate • enter select • q quit";
      const csHint = isCheatsheetVisible() ? "" : " • ? cheatsheet";
      const status = this.statusMessage || (hint + csHint);
      drawStatusBar(status, `screen: ${s.name}`);
    }
  }

  async start(initialScreen: string) {
    screen.altBuffer();
    cursor.hide();

    this.activeScreen = initialScreen;
    const initial = this.screens.get(initialScreen);
    initial?.onEnter?.();

    startInput((key) => {
      // Global: Ctrl+C to quit
      if (key.ctrl && key.name === "c") {
        this.shutdown();
        return;
      }
      // Global: ? to toggle cheatsheet (never steal ? from active text input)
      const currentScreen = this.screens.get(this.activeScreen);
      if (shouldToggleCheatsheet(key, Boolean(currentScreen?.handlesTextInput), isCheatsheetVisible())) {
        toggleCheatsheet();
        this.requestRender();
        return;
      }
      // Swallow all keys when cheatsheet is open (except ? and Esc)
      if (isCheatsheetVisible()) {
        if (key.name === "escape") {
          toggleCheatsheet();
          this.requestRender();
        }
        return;
      }
      // Global: q always quits (except in text input modes)
      if (key.name === "q" && !key.ctrl) {
        const s = this.screens.get(this.activeScreen);
        if (!s?.handlesTextInput) {
          this.shutdown();
          return;
        }
      }
      const s = this.screens.get(this.activeScreen);
      s?.onKey(key);
    });

    // Render loop at ~30fps
    this.renderTimer = setInterval(() => this.render(), 33);
    this.render();

    // Handle resize (force full clear so shrinking terminal leaves no artifacts)
    this.resizeListener = () => this.handleResize();
    process.stdout.on("resize", this.resizeListener);

    // Keep alive
    await new Promise(() => {});
  }

  shutdown() {
    if (this.renderTimer) {
      clearInterval(this.renderTimer);
      this.renderTimer = null;
    }
    if (this.statusTimeout) {
      clearTimeout(this.statusTimeout);
      this.statusTimeout = null;
    }
    if (this.resizeListener) {
      process.stdout.off("resize", this.resizeListener);
      this.resizeListener = null;
    }
    stopInput();
    cursor.show();
    screen.mainBuffer();
    process.exit(0);
  }
}

export const app = new App();
