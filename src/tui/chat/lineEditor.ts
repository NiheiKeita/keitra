/** A single-line-or-more text field with a cursor, kept as plain data so it's easy to test. */
export interface LineState {
  text: string;
  /** Cursor position in code points. */
  cursor: number;
}

export const EMPTY_LINE: LineState = { text: "", cursor: 0 };

export type LineOp =
  | { type: "insert"; text: string }
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "left" }
  | { type: "right" }
  | { type: "home" }
  | { type: "end" }
  | { type: "deleteWord" }
  | { type: "killToStart" }
  | { type: "killToEnd" }
  | { type: "set"; text: string };

const chars = (s: string): string[] => [...s];

/** Where the line the cursor is on starts and ends, for Ctrl+A / Ctrl+E in a multi-line draft. */
function lineBounds(cs: string[], cursor: number): [number, number] {
  let start = cursor;
  while (start > 0 && cs[start - 1] !== "\n") start--;
  let end = cursor;
  while (end < cs.length && cs[end] !== "\n") end++;
  return [start, end];
}

export function editLine(state: LineState, op: LineOp): LineState {
  const cs = chars(state.text);
  const cursor = Math.min(Math.max(0, state.cursor), cs.length);
  const make = (next: string[], at: number): LineState => ({ text: next.join(""), cursor: at });
  switch (op.type) {
    case "insert": {
      const ins = chars(op.text);
      return make([...cs.slice(0, cursor), ...ins, ...cs.slice(cursor)], cursor + ins.length);
    }
    case "backspace":
      return cursor === 0 ? state : make([...cs.slice(0, cursor - 1), ...cs.slice(cursor)], cursor - 1);
    case "delete":
      return cursor >= cs.length ? state : make([...cs.slice(0, cursor), ...cs.slice(cursor + 1)], cursor);
    case "left":
      return { text: state.text, cursor: Math.max(0, cursor - 1) };
    case "right":
      return { text: state.text, cursor: Math.min(cs.length, cursor + 1) };
    case "home":
      return { text: state.text, cursor: lineBounds(cs, cursor)[0] };
    case "end":
      return { text: state.text, cursor: lineBounds(cs, cursor)[1] };
    case "deleteWord": {
      let start = cursor;
      while (start > 0 && /\s/.test(cs[start - 1]!)) start--;
      while (start > 0 && !/\s/.test(cs[start - 1]!)) start--;
      return make([...cs.slice(0, start), ...cs.slice(cursor)], start);
    }
    case "killToStart": {
      const [start] = lineBounds(cs, cursor);
      return make([...cs.slice(0, start), ...cs.slice(cursor)], start);
    }
    case "killToEnd": {
      const [, end] = lineBounds(cs, cursor);
      return make([...cs.slice(0, cursor), ...cs.slice(end)], cursor);
    }
    case "set":
      return { text: op.text, cursor: chars(op.text).length };
  }
}

/** The draft split around the cursor, for drawing it. */
export function splitAtCursor(state: LineState): { before: string; at: string; after: string } {
  const cs = chars(state.text);
  const at = cs[state.cursor];
  return {
    before: cs.slice(0, state.cursor).join(""),
    at: at === undefined || at === "\n" ? " " : at,
    after: cs.slice(state.cursor + (at === undefined || at === "\n" ? 0 : 1)).join(""),
  };
}
