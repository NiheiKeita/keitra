import { describe, expect, it } from "vitest";
import { EMPTY_LINE, editLine, splitAtCursor, type LineOp, type LineState } from "../src/tui/chat/lineEditor.js";
import { inlineSpans, renderMarkdown } from "../src/tui/chat/markdown.js";
import {
  activityLines,
  completeCommand,
  displayWidth,
  padDisplay,
  truncateDisplay,
  withoutTaskIds,
  elapsedLabel,
  statusLines,
  suggestCommands,
} from "../src/tui/chat/chatModel.js";
import type { Task } from "../src/core/domain/task.js";
import type { OutboundActionRecord } from "../src/core/db/repositories/outboundActionRepository.js";

const run = (ops: LineOp[], start: LineState = EMPTY_LINE): LineState => ops.reduce(editLine, start);

describe("line editor", () => {
  it("inserts at the cursor and moves it, counting Japanese and emoji as one character", () => {
    const s = run([{ type: "insert", text: "ログ直して" }, { type: "left" }, { type: "left" }, { type: "left" }, { type: "insert", text: "インを" }]);
    expect(s).toEqual({ text: "ログインを直して", cursor: 5 });
    expect(run([{ type: "insert", text: "a👍b" }, { type: "left" }, { type: "backspace" }])).toEqual({ text: "ab", cursor: 1 });
  });

  it("deletes words and kills to either end of the current line", () => {
    const s = run([{ type: "insert", text: "fix the  login" }, { type: "deleteWord" }]);
    expect(s.text).toBe("fix the  ");
    expect(run([{ type: "deleteWord" }], s).text).toBe("fix ");
    const multi = run([{ type: "set", text: "one\ntwo three" }, { type: "left" }, { type: "left" }, { type: "killToStart" }]);
    expect(multi).toEqual({ text: "one\nee", cursor: 4 });
    expect(run([{ type: "home" }, { type: "right" }, { type: "killToEnd" }], multi).text).toBe("one\ne");
  });

  it("stays in bounds and draws the cursor", () => {
    expect(run([{ type: "backspace" }, { type: "left" }, { type: "delete" }])).toEqual(EMPTY_LINE);
    expect(splitAtCursor({ text: "abc", cursor: 1 })).toEqual({ before: "a", at: "b", after: "c" });
    expect(splitAtCursor({ text: "abc", cursor: 3 })).toEqual({ before: "abc", at: " ", after: "" });
    expect(splitAtCursor({ text: "a\nb", cursor: 1 })).toEqual({ before: "a", at: " ", after: "\nb" });
  });
});

describe("markdown for replies", () => {
  it("handles bold, code, headings, lists and fences", () => {
    expect(inlineSpans("**完了**: `npm test` が通りました")).toEqual([
      { text: "完了", bold: true },
      { text: ": " },
      { text: "npm test", code: true },
      { text: " が通りました" },
    ]);
    const lines = renderMarkdown("\n## 結果\n\n\n- 一つ目\n2) 二つ目\n```\nnpm ci\n```\nおわり\n");
    expect(lines.map((l) => [l.kind, l.marker ?? "", l.spans.map((s) => s.text).join("")])).toEqual([
      ["heading", "", "結果"],
      ["blank", "", ""],
      ["bullet", "•", "一つ目"],
      ["bullet", "2.", "二つ目"],
      ["code", "", "npm ci"],
      ["text", "", "おわり"],
    ]);
  });
});

const task = (id: string, status: Task["status"], updatedAt: string, title = `t-${id}`): Task => ({
  id,
  repositoryId: "r",
  title,
  description: "",
  status,
  waitingKind: status === "WAITING_USER" ? "review" : null,
  priority: "normal",
  agent: "claude-code",
  branchName: null,
  worktreePath: null,
  archivedAt: null,
  createdAt: updatedAt,
  updatedAt,
});

describe("chat screen helpers", () => {
  it("suggests and completes slash commands", () => {
    expect(suggestCommands("/ap").map((c) => c.name)).toEqual(["approve"]);
    expect(suggestCommands("/").length).toBeGreaterThan(5);
    expect(suggestCommands("/approve 3")).toEqual([]);
    expect(suggestCommands("hello")).toEqual([]);
    expect(completeCommand("/ap")).toBe("/approve ");
    expect(completeCommand("/st")).toBe("/status");
    expect(completeCommand("/t")).toBe(null);
    expect(completeCommand("/zz")).toBe(null);
  });

  it("measures and fits text by terminal columns", () => {
    expect(displayWidth("/show <番号>")).toBe(12);
    expect(padDisplay("番号", 6)).toBe("番号  ");
    expect(truncateDisplay("ログイン画面を直す", 9)).toBe("ログイン…");
    expect(truncateDisplay("abc", 9)).toBe("abc");
    expect(withoutTaskIds("「t」(de4bda44-9e17-4eaf-b4d4-0448a331aa16) が失敗になりました。")).toBe("「t」が失敗になりました。");
    expect(withoutTaskIds("task (de4bda44-9e17-4eaf-b4d4-0448a331aa16) failed")).toBe("task failed");
  });

  it("labels elapsed time", () => {
    expect(elapsedLabel(10_000)).toBe("たった今");
    expect(elapsedLabel(12 * 60_000)).toBe("12分");
    expect(elapsedLabel(65 * 60_000)).toBe("1時間5分");
    expect(elapsedLabel(120 * 60_000)).toBe("2時間");
  });

  it("shows work in flight and groups /status, waiting first", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    const tasks = [
      task("a", "WORKING", "2026-12-15T11:48:00Z", "ログイン修正"),
      task("b", "TESTING", "2026-12-15T11:58:00Z", "日付テスト"),
      task("c", "PREPARING", "2026-12-15T11:59:00Z", "順番待ち"),
      task("d", "WAITING_USER", "2026-12-15T11:00:00Z", "README"),
      task("e", "DONE", "2026-12-15T09:00:00Z", "昨日の"),
      task("f", "DONE", "2026-12-13T09:00:00Z", "古い"),
    ];
    expect(activityLines(tasks, now).map((a) => `${a.label} ${a.title} ${a.elapsed}`)).toEqual([
      "作業中 ログイン修正 12分",
      "テスト中 日付テスト 2分",
    ]);
    const lines = statusLines(tasks, [{ id: 4, taskId: "d", status: "proposed" } as OutboundActionRecord], now);
    expect(lines[0]).toBe("あなた待ち（1）");
    expect(lines.join("\n")).toContain("作業中（2）");
    expect(lines.join("\n")).toContain("順番待ち（1）");
    expect(lines.join("\n")).toContain("完了  昨日の");
    expect(lines.join("\n")).not.toContain("古い");
    expect(statusLines([], [], now)).toEqual(["動いているタスクも、あなた待ちのものもありません。"]);
  });
});
