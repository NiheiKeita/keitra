import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { EventRepository } from "../src/core/db/repositories/eventRepository.js";

describe("EventRepository", () => {
  let db: KeitraDatabase;
  let events: EventRepository;
  let taskId: string;

  beforeEach(() => {
    db = openDatabase(":memory:");
    db.prepare(
      `INSERT INTO repositories (id, name, path) VALUES ('repo-1', 'demo', '/tmp/demo')`,
    ).run();
    const tasks = new TaskRepository(db);
    taskId = tasks.create({ repositoryId: "repo-1", title: "A", description: "" }).id;
    events = new EventRepository(db);
  });

  it("lists only the newest events, oldest first", () => {
    for (let i = 0; i < 5; i++) {
      events.append({ event: "TASK_STATUS_CHANGED", taskId, actor: `actor-${i}` });
    }
    const recent = events.listRecentByTaskId(taskId, 3);
    expect(recent.map((e) => e.actor)).toEqual(["actor-2", "actor-3", "actor-4"]);
  });

  it("appends and lists events in order", () => {
    events.append({ event: "TASK_CREATED", taskId, actor: "system" });
    events.append({
      event: "TASK_STATUS_CHANGED",
      taskId,
      actor: "system",
      data: { from: "QUEUED", to: "ANALYZING" },
    });
    const list = events.listByTaskId(taskId);
    expect(list).toHaveLength(2);
    expect(list[0]!.event).toBe("TASK_CREATED");
    expect(list[1]!.data).toEqual({ from: "QUEUED", to: "ANALYZING" });
  });

  it("forbids UPDATE on task_events (append-only)", () => {
    const event = events.append({ event: "TASK_CREATED", taskId, actor: "system" });
    expect(() =>
      db.prepare(`UPDATE task_events SET actor = 'someone-else' WHERE id = ?`).run(event.id),
    ).toThrow(/append-only/);
  });

  it("forbids DELETE on task_events (append-only)", () => {
    const event = events.append({ event: "TASK_CREATED", taskId, actor: "system" });
    expect(() => db.prepare(`DELETE FROM task_events WHERE id = ?`).run(event.id)).toThrow(
      /append-only/,
    );
  });
});
