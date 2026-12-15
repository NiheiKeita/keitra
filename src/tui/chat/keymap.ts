import type { LineOp } from "./lineEditor.js";

/** The parts of Ink's `key` object the chat input looks at. */
export interface KeyInfo {
  ctrl?: boolean;
  meta?: boolean;
  return?: boolean;
  backspace?: boolean;
  delete?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
  tab?: boolean;
  escape?: boolean;
}

/** What one key press (or pasted chunk) asks the chat input to do. */
export type InputAction =
  | { type: "edit"; op: LineOp }
  | { type: "enter" }
  | { type: "quit" }
  | { type: "clearScreen" }
  | { type: "complete" }
  | { type: "history"; direction: -1 | 1 }
  /** Typed or pasted text; an Enter between parts submits the part before it. */
  | { type: "text"; parts: string[] };

const CLEAR_LINE: InputAction = { type: "edit", op: { type: "set", text: "" } };

const CTRL_EDITS: Record<string, LineOp> = {
  a: { type: "home" },
  e: { type: "end" },
  w: { type: "deleteWord" },
  u: { type: "killToStart" },
  k: { type: "killToEnd" },
};

/**
 * Maps a key press to what the chat input does, given whether the line has
 * text. Pure, so the shortcuts are testable without a terminal.
 */
export function inputAction(char: string, key: KeyInfo, hasText: boolean): InputAction | null {
  if (key.ctrl) {
    if (char === "c") return hasText ? CLEAR_LINE : { type: "quit" };
    if (char === "d") return hasText ? { type: "edit", op: { type: "delete" } } : { type: "quit" };
    if (char === "l") return { type: "clearScreen" };
    const op = CTRL_EDITS[char];
    return op ? { type: "edit", op } : null;
  }
  if (key.return) return { type: "enter" };
  // Most terminals send DEL for the Backspace key; Ink reports it as delete.
  if (key.backspace || key.delete) return { type: "edit", op: { type: "backspace" } };
  if (key.leftArrow) return { type: "edit", op: { type: "left" } };
  if (key.rightArrow) return { type: "edit", op: { type: "right" } };
  if (key.tab) return { type: "complete" };
  if (key.upArrow) return { type: "history", direction: -1 };
  if (key.downArrow) return { type: "history", direction: 1 };
  if (key.escape) return hasText ? CLEAR_LINE : null;
  if (key.meta || !char) return null;
  // A chunk can carry Enter along with the text before it ("て\r").
  return { type: "text", parts: char.split(/\r\n?|\n/) };
}

/**
 * One step through sent lines with ↑/↓. `index` is where the user is
 * (null: not browsing); returns the new index and the text to show, or
 * null when there is no history.
 */
export function historyStep(
  history: readonly string[],
  index: number | null,
  direction: -1 | 1,
): { index: number; text: string } | null {
  if (history.length === 0) return null;
  const next = Math.min(history.length, Math.max(0, (index ?? history.length) + direction));
  return { index: next, text: next === history.length ? "" : (history[next] ?? "") };
}

/** Enter on a line ending in a backslash adds a new line instead of sending, like in `claude`. */
export function continuesLine(text: string): boolean {
  return text.endsWith("\\");
}
