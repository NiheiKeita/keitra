import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { EventRepository } from "../src/core/db/repositories/eventRepository.js";
import { MessageRepository } from "../src/core/db/repositories/messageRepository.js";
import { MessageService } from "../src/core/tasks/messageService.js";

describe("MessageService", () => {
  let db: KeitraDatabase;
  let service: MessageService;
  let taskId: string;

  beforeEach(() => {
    db = openDatabase(":memory:");
    db.prepare(`INSERT INTO repositories (id, name, path) VALUES ('repo-1', 'demo', '/tmp/demo')`).run();
    taskId = new TaskRepository(db).create({ repositoryId: "repo-1", title: "A", description: "" }).id;
    service = new MessageService(new MessageRepository(db), new EventRepository(db));
  });

  it("stores messages and preserves order", () => {
    service.send({ taskId, role: "user", content: "please fix X" }, "user");
    service.send({ taskId, role: "agent", content: "working on it" }, "claude-code");
    const history = service.history(taskId);
    expect(history.map((m) => m.content)).toEqual(["please fix X", "working on it"]);
  });

  it("records a message event for every message", () => {
    service.send({ taskId, role: "user", content: "hi" }, "user");
    const events = new EventRepository(db).listByTaskId(taskId);
    expect(events.some((e) => e.event === "AGENT_MESSAGE_SENT")).toBe(true);
  });

  it("uses AGENT_MESSAGE_RECEIVED for agent-authored messages", () => {
    service.send({ taskId, role: "agent", content: "done" }, "claude-code");
    const events = new EventRepository(db).listByTaskId(taskId);
    expect(events.some((e) => e.event === "AGENT_MESSAGE_RECEIVED")).toBe(true);
  });
});
