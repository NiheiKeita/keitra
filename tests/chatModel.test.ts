import { describe, expect, it } from "vitest";
import { parseChatInput, parseId, splitSettled, taskLines, waitingSummary } from "../src/tui/chat/chatModel.js";
import type { SecretaryMessage } from "../src/core/db/repositories/secretaryMessageRepository.js";
import type { Task } from "../src/core/domain/task.js";
import type { OutboundActionRecord } from "../src/core/db/repositories/outboundActionRepository.js";

const msg = (id: number, pending = false): SecretaryMessage => ({
  id,
  role: "secretary",
  content: `m${id}`,
  taskId: null,
  pending,
  createdAt: "",
});

const task = (id: string, status: Task["status"], waitingKind: Task["waitingKind"] = null): Task => ({
  id,
  repositoryId: "r",
  title: `t-${id}`,
  description: "",
  status,
  waitingKind,
  priority: "normal",
  agent: "claude-code",
  branchName: null,
  worktreePath: null,
  archivedAt: null,
  createdAt: "",
  updatedAt: "",
});

describe("chat screen model", () => {
  it("tells commands from messages", () => {
    expect(parseChatInput("  ")).toEqual({ kind: "empty" });
    expect(parseChatInput("READMEを直して")).toEqual({ kind: "message", text: "READMEを直して" });
    expect(parseChatInput("/approve 3")).toEqual({ kind: "command", name: "approve", arg: "3" });
    expect(parseChatInput("/HELP")).toEqual({ kind: "command", name: "help", arg: "" });
    expect(parseChatInput("//etc/hosts を見て")).toEqual({ kind: "message", text: "/etc/hosts を見て" });
    expect(parseId("#12")).toBe(12);
    expect(parseId("x")).toBeNull();
  });

  it("settles everything before the first streaming reply", () => {
    expect(splitSettled([msg(1), msg(2)])).toEqual({ settled: [msg(1), msg(2)], live: [] });
    expect(splitSettled([msg(1), msg(2, true), msg(3)])).toEqual({ settled: [msg(1)], live: [msg(2, true), msg(3)] });
  });

  it("lists what waits on the user, proposals first, and counts the rest", () => {
    const tasks = [
      task("a", "WAITING_USER", "approval"),
      task("b", "WAITING_USER", "input"),
      task("c", "WORKING"),
      task("d", "TESTING"),
      task("e", "PREPARING"),
      task("f", "DONE"),
    ];
    const proposal = { id: 7, taskId: "a", status: "proposed" } as OutboundActionRecord;
    const summary = waitingSummary(tasks, [proposal]);
    expect(summary.lines).toHaveLength(2);
    expect(summary.lines[0]).toContain("/approve 7");
    expect(summary.lines[1]).toContain("返事待ち");
    expect(summary.running).toBe(2);
    expect(summary.queued).toBe(1);
    expect(taskLines(tasks)).toHaveLength(5);
    expect(taskLines([task("f", "DONE")])).toEqual(["動いているタスクはありません。"]);
  });
});
