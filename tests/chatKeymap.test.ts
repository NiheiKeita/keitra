import { describe, expect, it } from "vitest";
import { continuesLine, historyStep, inputAction } from "../src/tui/chat/keymap.js";

describe("chat keymap", () => {
  it("maps Ctrl shortcuts, depending on whether the line has text", () => {
    expect(inputAction("c", { ctrl: true }, true)).toEqual({ type: "edit", op: { type: "set", text: "" } });
    expect(inputAction("c", { ctrl: true }, false)).toEqual({ type: "quit" });
    expect(inputAction("d", { ctrl: true }, true)).toEqual({ type: "edit", op: { type: "delete" } });
    expect(inputAction("d", { ctrl: true }, false)).toEqual({ type: "quit" });
    expect(inputAction("a", { ctrl: true }, true)).toEqual({ type: "edit", op: { type: "home" } });
    expect(inputAction("e", { ctrl: true }, true)).toEqual({ type: "edit", op: { type: "end" } });
    expect(inputAction("w", { ctrl: true }, true)).toEqual({ type: "edit", op: { type: "deleteWord" } });
    expect(inputAction("u", { ctrl: true }, true)).toEqual({ type: "edit", op: { type: "killToStart" } });
    expect(inputAction("k", { ctrl: true }, true)).toEqual({ type: "edit", op: { type: "killToEnd" } });
    expect(inputAction("l", { ctrl: true }, true)).toEqual({ type: "clearScreen" });
    expect(inputAction("x", { ctrl: true }, true)).toBeNull();
  });

  it("maps the other keys", () => {
    expect(inputAction("", { return: true }, true)).toEqual({ type: "enter" });
    expect(inputAction("", { backspace: true }, true)).toEqual({ type: "edit", op: { type: "backspace" } });
    expect(inputAction("", { delete: true }, true)).toEqual({ type: "edit", op: { type: "backspace" } });
    expect(inputAction("", { leftArrow: true }, true)).toEqual({ type: "edit", op: { type: "left" } });
    expect(inputAction("", { rightArrow: true }, true)).toEqual({ type: "edit", op: { type: "right" } });
    expect(inputAction("", { tab: true }, true)).toEqual({ type: "complete" });
    expect(inputAction("", { upArrow: true }, true)).toEqual({ type: "history", direction: -1 });
    expect(inputAction("", { downArrow: true }, true)).toEqual({ type: "history", direction: 1 });
    expect(inputAction("", { escape: true }, true)).toEqual({ type: "edit", op: { type: "set", text: "" } });
    expect(inputAction("", { escape: true }, false)).toBeNull();
    expect(inputAction("x", { meta: true }, true)).toBeNull();
    expect(inputAction("", {}, true)).toBeNull();
  });

  it("splits a pasted chunk at its line breaks", () => {
    expect(inputAction("直して\r", {}, false)).toEqual({ type: "text", parts: ["直して", ""] });
    expect(inputAction("a\r\nb", {}, false)).toEqual({ type: "text", parts: ["a", "b"] });
    expect(inputAction("abc", {}, false)).toEqual({ type: "text", parts: ["abc"] });
  });

  it("steps through sent lines", () => {
    const h = ["one", "two"];
    expect(historyStep([], null, -1)).toBeNull();
    expect(historyStep(h, null, -1)).toEqual({ index: 1, text: "two" });
    expect(historyStep(h, 1, -1)).toEqual({ index: 0, text: "one" });
    expect(historyStep(h, 0, -1)).toEqual({ index: 0, text: "one" });
    expect(historyStep(h, 1, 1)).toEqual({ index: 2, text: "" });
    expect(historyStep(h, null, 1)).toEqual({ index: 2, text: "" });
  });

  it("treats a trailing backslash as a new line", () => {
    expect(continuesLine("first line\\")).toBe(true);
    expect(continuesLine("send this")).toBe(false);
  });
});
