import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDataVersionReader,
  openDatabase,
  type KeitraDatabase,
} from "../src/core/db/connection.js";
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

  describe("stream", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("writes partial content while streaming and the event only on finish", () => {
      const reply = service.stream({ taskId, role: "agent" }, "claude-code", 100);
      reply.append("hel");
      expect(service.history(taskId)).toHaveLength(0);

      vi.advanceTimersByTime(100);
      expect(service.history(taskId).map((m) => m.content)).toEqual(["hel"]);
      const eventsBefore = new EventRepository(db).listByTaskId(taskId);
      expect(eventsBefore.some((e) => e.event === "AGENT_MESSAGE_RECEIVED")).toBe(false);

      reply.append("lo");
      const final = reply.finish();
      expect(final.content).toBe("hello");
      expect(service.history(taskId).map((m) => m.content)).toEqual(["hello"]);
      const received = new EventRepository(db)
        .listByTaskId(taskId)
        .filter((e) => e.event === "AGENT_MESSAGE_RECEIVED");
      expect(received).toHaveLength(1);
      expect(received[0]!.data.messageId).toBe(final.id);
    });

    it("still saves one message when nothing was streamed", () => {
      const reply = service.stream({ taskId, role: "agent" }, "claude-code", 100);
      reply.finish();
      reply.finish();
      expect(service.history(taskId).map((m) => m.content)).toEqual([""]);
    });
  });

  it("changes the data version when the DB is written", () => {
    const version = createDataVersionReader(db);
    const before = version();
    expect(version()).toBe(before);
    service.send({ taskId, role: "user", content: "hi" }, "user");
    expect(version()).not.toBe(before);
  });
});
