// Raw keyboard input handling for TUI
// Parses ANSI escape sequences into structured key events

export interface KeyEvent {
  name: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  raw: string;
}

type KeyHandler = (key: KeyEvent) => void;

let currentHandler: KeyHandler | null = null;
let rawMode = false;

export function startInput(handler: KeyHandler) {
  currentHandler = handler;
  if (!rawMode && process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(true);
      rawMode = true;
    } catch {
      // EPERM on some WSL/tmux combos — fall back to line mode
      rawMode = false;
    }
  }
  process.stdin.resume();
  process.stdin.setEncoding("utf-8");
  process.stdin.on("data", onData);
}

export function stopInput() {
  process.stdin.removeListener("data", onData);
  process.stdin.pause();
  if (rawMode && process.stdin.isTTY) {
    process.stdin.setRawMode(false);
    rawMode = false;
  }
  currentHandler = null;
}

function onData(data: string) {
  if (!currentHandler) return;
  for (const key of parseInputChunk(data)) {
    currentHandler(key);
  }
}

export function parseInputChunk(data: string): KeyEvent[] {
  const events: KeyEvent[] = [];
  let i = 0;
  while (i < data.length) {
    const key = parseKey(data, i);
    i += Math.max(1, key.raw.length);
    events.push(key);
  }
  return events;
}

const CSI_RE = /^\x1b\[[0-9;?]*[ -/]*[@-~]/;

export function parseKey(data: string, offset: number): KeyEvent {
  const ch = data[offset]!;
  const rest = data.slice(offset);

  // Ctrl+C
  if (ch === "\x03") return { name: "c", ctrl: true, shift: false, alt: false, raw: ch };
  // Ctrl+D
  if (ch === "\x04") return { name: "d", ctrl: true, shift: false, alt: false, raw: ch };
  // Enter
  if (ch === "\r" || ch === "\n") return { name: "return", ctrl: false, shift: false, alt: false, raw: ch };
  // Tab
  if (ch === "\t") return { name: "tab", ctrl: false, shift: false, alt: false, raw: ch };
  // Backspace
  if (ch === "\x7f" || ch === "\b") return { name: "backspace", ctrl: false, shift: false, alt: false, raw: ch };
  // Escape sequences
  if (ch === "\x1b") {
    if (rest.startsWith("\x1b[A") || rest.startsWith("\x1bOA")) return { name: "up", ctrl: false, shift: false, alt: false, raw: rest.slice(0, 3) };
    if (rest.startsWith("\x1b[B") || rest.startsWith("\x1bOB")) return { name: "down", ctrl: false, shift: false, alt: false, raw: rest.slice(0, 3) };
    if (rest.startsWith("\x1b[C") || rest.startsWith("\x1bOC")) return { name: "right", ctrl: false, shift: false, alt: false, raw: rest.slice(0, 3) };
    if (rest.startsWith("\x1b[D") || rest.startsWith("\x1bOD")) return { name: "left", ctrl: false, shift: false, alt: false, raw: rest.slice(0, 3) };
    if (rest.startsWith("\x1b[H") || rest.startsWith("\x1bOH")) return { name: "home", ctrl: false, shift: false, alt: false, raw: rest.slice(0, 3) };
    if (rest.startsWith("\x1b[F") || rest.startsWith("\x1bOF")) return { name: "end", ctrl: false, shift: false, alt: false, raw: rest.slice(0, 3) };
    if (rest.startsWith("\x1b[1~") || rest.startsWith("\x1b[7~")) return { name: "home", ctrl: false, shift: false, alt: false, raw: rest.slice(0, 4) };
    if (rest.startsWith("\x1b[4~") || rest.startsWith("\x1b[8~")) return { name: "end", ctrl: false, shift: false, alt: false, raw: rest.slice(0, 4) };
    if (rest.startsWith("\x1b[3~")) return { name: "delete", ctrl: false, shift: false, alt: false, raw: "\x1b[3~" };
    if (rest.startsWith("\x1b[5~")) return { name: "pageup", ctrl: false, shift: false, alt: false, raw: "\x1b[5~" };
    if (rest.startsWith("\x1b[6~")) return { name: "pagedown", ctrl: false, shift: false, alt: false, raw: "\x1b[6~" };
    // Shift+Tab
    if (rest.startsWith("\x1b[Z")) return { name: "tab", ctrl: false, shift: true, alt: false, raw: "\x1b[Z" };
    // Consume unrecognized CSI sequences (e.g. mouse reports, modified keys) without leaking chars
    const csi = rest.match(CSI_RE);
    if (csi) {
      return { name: "unknown", ctrl: false, shift: false, alt: false, raw: csi[0] };
    }
    // Plain escape
    return { name: "escape", ctrl: false, shift: false, alt: false, raw: ch };
  }
  // Ctrl+letter
  if (ch.charCodeAt(0) < 27) {
    return { name: String.fromCharCode(ch.charCodeAt(0) + 96), ctrl: true, shift: false, alt: false, raw: ch };
  }
  // Regular character
  return { name: ch, ctrl: false, shift: false, alt: false, raw: ch };
}
