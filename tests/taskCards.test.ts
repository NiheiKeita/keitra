import { describe, expect, it } from "vitest";
import { TASK_STATUSES, WAITING_KINDS } from "../src/core/domain/status.js";
import { orderTasksForCards, outboundLine, taskCardFor, verificationLine } from "../src/tui/taskCards.js";
import { visibleTaskWindow } from "../src/tui/taskWindow.js";
import type { Task } from "../src/core/domain/task.js";

function task(id: string, status: Task["status"], updatedAt: string, waitingKind: Task["waitingKind"] = null): Task {
  return {
    id,
    repositoryId: "r",
    title: id,
    description: "",
    status,
    waitingKind: status === "WAITING_USER" ? (waitingKind ?? "input") : null,
    priority: "normal",
    agent: "claude-code",
    branchName: null,
    worktreePath: null,
    archivedAt: null,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe("taskCardFor", () => {
  it("gives every status a pile and a label", () => {
    const expected: Record<Task["status"], string> = {
      QUEUED: "working",
      ANALYZING: "working",
      PREPARING: "working",
      WORKING: "working",
      TESTING: "working",
      REVIEWING: "working",
      PUBLISHING: "working",
      WAITING_USER: "waiting",
      PAUSED: "stopped",
      FAILED: "stopped",
      DONE: "done",
      CANCELLED: "done",
    };
    for (const status of TASK_STATUSES) {
      const card = taskCardFor({ status, waitingKind: status === "WAITING_USER" ? "input" : null });
      expect(card.group).toBe(expected[status]);
      expect(card.label).not.toBe("");
      expect(card.label).not.toBe(status);
    }
  });

  it("tells the waiting kinds apart and offers a/d only for approvals", () => {
    const labels = WAITING_KINDS.map((kind) => taskCardFor({ status: "WAITING_USER", waitingKind: kind }));
    expect(new Set(labels.map((c) => c.label)).size).toBe(WAITING_KINDS.length);
    expect(taskCardFor({ status: "WAITING_USER", waitingKind: "approval" }).hint).toContain("a: 承認");
    expect(taskCardFor({ status: "WAITING_USER", waitingKind: "input" }).hint).not.toContain("a: 承認");
    expect(taskCardFor({ status: "DONE", waitingKind: null }).hint).toBeNull();
  });
});

describe("orderTasksForCards", () => {
  it("puts tasks waiting for you first, then working, stopped and done, newest first", () => {
    const ordered = orderTasksForCards([
      task("done-old", "DONE", "2026-01-01"),
      task("working", "WORKING", "2026-01-02"),
      task("wait-old", "WAITING_USER", "2026-01-03", "approval"),
      task("failed", "FAILED", "2026-01-04"),
      task("wait-new", "WAITING_USER", "2026-01-05"),
      task("done-new", "DONE", "2026-01-06"),
    ]);
    expect(ordered.map((t) => t.id)).toEqual(["wait-new", "wait-old", "working", "failed", "done-new", "done-old"]);
  });

  it("keeps the window on the top cards and follows the selection down", () => {
    const tasks = Array.from({ length: 10 }, (_, i) => task(`t${i}`, "DONE", "2026-01-01"));
    expect(visibleTaskWindow(tasks, null, 3, "head").map((t) => t.id)).toEqual(["t0", "t1", "t2"]);
    expect(visibleTaskWindow(tasks, "t5", 3, "head").map((t) => t.id)).toEqual(["t3", "t4", "t5"]);
  });

  it("orders a thousand tasks quickly", () => {
    const tasks = Array.from({ length: 1000 }, (_, i) =>
      task(`t${i}`, TASK_STATUSES[i % TASK_STATUSES.length]!, `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z`),
    );
    const started = performance.now();
    orderTasksForCards(tasks);
    expect(performance.now() - started).toBeLessThan(50);
  });
});

describe("detail lines", () => {
  it("summarise verification and the PR", () => {
    expect(verificationLine(null)).toContain("まだ");
    expect(
      verificationLine({ kind: "verified", commitCount: 2, changedFiles: ["a", "b", "c"], testPassed: true }),
    ).toBe("検証: コミット2件 · 3ファイル · テスト成功");
    expect(outboundLine([])).toBe("PR: (なし)");
    expect(outboundLine([{ status: "proposed", result: null }])).toContain("承認待ち");
    expect(outboundLine([{ status: "executed", result: { url: "https://github.com/a/b/pull/1" } }])).toBe(
      "PR: https://github.com/a/b/pull/1",
    );
  });
});
