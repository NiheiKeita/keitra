import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { EventRepository } from "../src/core/db/repositories/eventRepository.js";
import { ApprovalRepository } from "../src/core/db/repositories/approvalRepository.js";
import { TaskService } from "../src/core/tasks/taskService.js";
import { ApprovalService } from "../src/core/approvals/approvalService.js";
import { NoopNotifier } from "../src/core/notify/notifier.js";
import type { PermissionRequest } from "../src/core/agent/agentAdapter.js";

const OPTIONS = [
  { kind: "allow_once", name: "Allow", optionId: "allow" },
  { kind: "reject_once", name: "Reject", optionId: "reject" },
];

describe("ApprovalService", () => {
  let db: KeitraDatabase;
  let taskService: TaskService;
  let approvals: ApprovalRepository;
  let events: EventRepository;
  let taskId: string;

  beforeEach(() => {
    db = openDatabase(":memory:");
    db.prepare(`INSERT INTO repositories (id, name, path) VALUES ('repo-1', 'demo', '/tmp/demo')`).run();
    const tasks = new TaskRepository(db);
    events = new EventRepository(db);
    taskService = new TaskService(tasks, events);
    approvals = new ApprovalRepository(db);
    const task = taskService.create({ repositoryId: "repo-1", title: "A", description: "" });
    taskId = task.id;
    taskService.transition(taskId, "ANALYZING", { actor: "test" });
    taskService.transition(taskId, "PREPARING", { actor: "test" });
    taskService.transition(taskId, "WORKING", { actor: "test" });
  });

  it("auto-approves a known-safe command without touching task status", async () => {
    const service = new ApprovalService(approvals, events, taskService, new NoopNotifier());
    const request: PermissionRequest = {
      options: OPTIONS,
      toolCall: { toolCallId: "t1", rawInput: { command: "git status" }, title: "`git status`" },
    };
    const decision = await service.handle(taskId, request);
    expect(decision).toEqual({ outcome: "selected", optionId: "allow" });
    expect(taskService.get(taskId).status).toBe("WORKING");
    const eventTypes = events.listByTaskId(taskId).map((e) => e.event);
    expect(eventTypes).toContain("APPROVAL_REQUESTED");
    expect(eventTypes).toContain("APPROVAL_GRANTED");
  });

  it("moves the task to WAITING_USER and blocks until granted", async () => {
    const service = new ApprovalService(approvals, events, taskService, new NoopNotifier(), {
      pollIntervalMs: 20,
      timeoutMs: 5000,
    });
    const request: PermissionRequest = {
      options: OPTIONS,
      toolCall: { toolCallId: "t2", rawInput: { command: "rm -rf ." }, title: "`rm -rf .`" },
    };

    const handlePromise = service.handle(taskId, request);
    // Give the service a moment to move to WAITING_USER and create the row.
    await new Promise((r) => setTimeout(r, 50));
    expect(taskService.get(taskId).status).toBe("WAITING_USER");

    const [pending] = service.listPending(taskId);
    expect(pending).toBeDefined();
    service.grant(pending!.id);

    const decision = await handlePromise;
    expect(decision).toEqual({ outcome: "selected", optionId: "allow" });
    expect(taskService.get(taskId).status).toBe("WORKING");
  });

  it("resumes with a rejection decision when denied", async () => {
    const service = new ApprovalService(approvals, events, taskService, new NoopNotifier(), {
      pollIntervalMs: 20,
      timeoutMs: 5000,
    });
    const request: PermissionRequest = {
      options: OPTIONS,
      toolCall: { toolCallId: "t3", rawInput: { command: "rm -rf ." }, title: "`rm -rf .`" },
    };

    const handlePromise = service.handle(taskId, request);
    await new Promise((r) => setTimeout(r, 50));
    const [pending] = service.listPending(taskId);
    service.deny(pending!.id);

    const decision = await handlePromise;
    expect(decision).toEqual({ outcome: "selected", optionId: "reject" });
    expect(taskService.get(taskId).status).toBe("WORKING");
  });

  it("denies by default when the timeout elapses with no decision", async () => {
    const service = new ApprovalService(approvals, events, taskService, new NoopNotifier(), {
      pollIntervalMs: 10,
      timeoutMs: 50,
    });
    const request: PermissionRequest = {
      options: OPTIONS,
      toolCall: { toolCallId: "t4", rawInput: { command: "rm -rf ." }, title: "`rm -rf .`" },
    };
    const decision = await service.handle(taskId, request);
    expect(decision).toEqual({ outcome: "selected", optionId: "reject" });
    const eventTypes = events.listByTaskId(taskId).map((e) => e.event);
    expect(eventTypes).toContain("APPROVAL_DENIED");
  });

  it("hard-blocks a denylisted command without ever asking the user (no WAITING_USER)", async () => {
    const service = new ApprovalService(approvals, events, taskService, new NoopNotifier());
    const request: PermissionRequest = {
      options: OPTIONS,
      toolCall: { toolCallId: "t5", rawInput: { command: "rm -rf /" }, title: "`rm -rf /`" },
    };
    const decision = await service.handle(taskId, request);
    expect(decision).toEqual({ outcome: "selected", optionId: "reject" });
    // Blocked instantly, without ever pausing the task.
    expect(taskService.get(taskId).status).toBe("WORKING");
    const eventTypes = events.listByTaskId(taskId).map((e) => e.event);
    expect(eventTypes).not.toContain("APPROVAL_REQUESTED");
    expect(eventTypes).toContain("APPROVAL_DENIED");
  });
});
