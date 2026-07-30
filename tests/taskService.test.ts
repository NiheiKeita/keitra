import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { EventRepository } from "../src/core/db/repositories/eventRepository.js";
import { TaskService, InvalidTransitionError } from "../src/core/tasks/taskService.js";

describe("TaskService", () => {
  let db: KeitraDatabase;
  let service: TaskService;

  beforeEach(() => {
    db = openDatabase(":memory:");
    db.prepare(`INSERT INTO repositories (id, name, path) VALUES ('repo-1', 'demo', '/tmp/demo')`).run();
    service = new TaskService(new TaskRepository(db), new EventRepository(db));
  });

  it("records a TASK_CREATED event on creation", () => {
    const task = service.create({ repositoryId: "repo-1", title: "A", description: "" });
    const events = new EventRepository(db).listByTaskId(task.id);
    expect(events.map((e) => e.event)).toEqual(["TASK_CREATED"]);
  });

  it("allows a valid transition and records TASK_STATUS_CHANGED", () => {
    const task = service.create({ repositoryId: "repo-1", title: "A", description: "" });
    const updated = service.transition(task.id, "ANALYZING", { actor: "secretary" });
    expect(updated.status).toBe("ANALYZING");
    const events = new EventRepository(db).listByTaskId(task.id);
    const statusEvent = events.find((e) => e.event === "TASK_STATUS_CHANGED");
    expect(statusEvent?.data).toMatchObject({ from: "QUEUED", to: "ANALYZING" });
  });

  it("rejects an invalid transition and records no event", () => {
    const task = service.create({ repositoryId: "repo-1", title: "A", description: "" });
    expect(() => service.transition(task.id, "DONE", { actor: "secretary" })).toThrow(
      InvalidTransitionError,
    );
    const events = new EventRepository(db).listByTaskId(task.id);
    expect(events.filter((e) => e.event === "TASK_STATUS_CHANGED")).toHaveLength(0);
  });

  it("cancels a task and records both TASK_STATUS_CHANGED and TASK_CANCELLED", () => {
    const task = service.create({ repositoryId: "repo-1", title: "A", description: "" });
    const cancelled = service.cancel(task.id, { actor: "user", reason: "no longer needed" });
    expect(cancelled.status).toBe("CANCELLED");
    const events = new EventRepository(db).listByTaskId(task.id).map((e) => e.event);
    expect(events).toContain("TASK_STATUS_CHANGED");
    expect(events).toContain("TASK_CANCELLED");
  });

  it("archives and unarchives a task without changing its status", () => {
    const task = service.create({ repositoryId: "repo-1", title: "A", description: "" });
    const archived = service.archive(task.id, { actor: "user", reason: "hide clutter" });

    expect(archived.status).toBe("QUEUED");
    expect(archived.archivedAt).toBeTruthy();
    expect(service.list()).toHaveLength(0);
    expect(service.listArchived()).toHaveLength(1);

    const unarchived = service.unarchive(task.id, { actor: "user" });
    expect(unarchived.archivedAt).toBeNull();
    expect(service.list()).toHaveLength(1);

    const events = new EventRepository(db).listByTaskId(task.id).map((e) => e.event);
    expect(events).toContain("TASK_ARCHIVED");
    expect(events).toContain("TASK_UNARCHIVED");
  });

  it("reopens a task for continuing an existing conversation", () => {
    const task = service.create({ repositoryId: "repo-1", title: "A", description: "" });
    service.transition(task.id, "ANALYZING", { actor: "secretary" });
    service.transition(task.id, "PREPARING", { actor: "secretary" });
    service.transition(task.id, "WORKING", { actor: "secretary" });
    service.transition(task.id, "TESTING", { actor: "secretary" });
    service.transition(task.id, "REVIEWING", { actor: "secretary" });
    service.transition(task.id, "DONE", { actor: "secretary" });

    const reopened = service.reopen(task.id, {
      actor: "user",
      reason: "continue conversation",
    });

    expect(reopened.status).toBe("ANALYZING");
    const events = new EventRepository(db).listByTaskId(task.id).map((e) => e.event);
    expect(events).toContain("TASK_REOPENED");
  });

  it("changes priority and records TASK_PRIORITY_CHANGED", () => {
    const task = service.create({ repositoryId: "repo-1", title: "A", description: "" });
    const updated = service.changePriority(task.id, "urgent", { actor: "user" });
    expect(updated.priority).toBe("urgent");
    const events = new EventRepository(db).listByTaskId(task.id);
    expect(events.some((e) => e.event === "TASK_PRIORITY_CHANGED")).toBe(true);
  });

  it("resolves and records conflicting instructions", () => {
    const task = service.create({ repositoryId: "repo-1", title: "A", description: "" });
    const resolved = service.resolveInstructions(
      task.id,
      [
        { target: "test-command", source: "repository_default", content: "npm test" },
        { target: "test-command", source: "user_direct", content: "npm run test:unit" },
      ],
      { actor: "secretary" },
    );
    expect(resolved[0]!.applied.content).toBe("npm run test:unit");
    const events = new EventRepository(db).listByTaskId(task.id).map((e) => e.event);
    expect(events).toContain("INSTRUCTION_RECEIVED");
    expect(events).toContain("INSTRUCTION_RESOLVED");
  });
});
