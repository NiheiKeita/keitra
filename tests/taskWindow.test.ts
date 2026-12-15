import { describe, expect, it } from "vitest";
import { visibleTaskWindow } from "../src/tui/taskWindow.js";
import type { Task } from "../src/core/domain/task.js";

function makeTasks(count: number): Task[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `t${i}`,
    repositoryId: "repo-1",
    title: `Task ${i}`,
    description: "",
    status: "QUEUED",
    waitingKind: null,
    priority: "normal",
    agent: "claude-code",
    branchName: null,
    worktreePath: null,
    archivedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }));
}

const ids = (tasks: Task[]) => tasks.map((t) => t.id);

describe("visibleTaskWindow", () => {
  it("returns every task when they fit", () => {
    expect(ids(visibleTaskWindow(makeTasks(3), "t0", 5))).toEqual(["t0", "t1", "t2"]);
  });

  it("shows the newest tasks by default", () => {
    expect(ids(visibleTaskWindow(makeTasks(10), null, 3))).toEqual(["t7", "t8", "t9"]);
  });

  it("scrolls up to keep an older selected task visible", () => {
    expect(ids(visibleTaskWindow(makeTasks(10), "t2", 3))).toEqual(["t2", "t3", "t4"]);
    expect(ids(visibleTaskWindow(makeTasks(10), "t8", 3))).toEqual(["t7", "t8", "t9"]);
  });
});
