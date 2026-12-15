import { canTransition } from "../domain/status.js";
import type { TaskStatus, WaitingKind } from "../domain/status.js";
import type { NewTask, Task, TaskPriority } from "../domain/task.js";
import type { TaskRepository } from "../db/repositories/taskRepository.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import { resolveInstructions, type Instruction, type ResolvedInstruction } from "./instructionResolver.js";

export class InvalidTransitionError extends Error {
  constructor(from: TaskStatus, to: TaskStatus) {
    super(`Cannot transition task from ${from} to ${to}`);
    this.name = "InvalidTransitionError";
  }
}

export class TaskService {
  constructor(
    private readonly tasks: TaskRepository,
    private readonly events: EventRepository,
  ) {}

  create(input: NewTask, actor = "user"): Task {
    const task = this.tasks.create(input);
    this.events.append({
      event: "TASK_CREATED",
      taskId: task.id,
      actor,
      data: { title: task.title, priority: task.priority, agent: task.agent },
    });
    return task;
  }

  get(id: string): Task {
    return this.tasks.getById(id);
  }

  list(): Task[] {
    return this.tasks.list();
  }

  listArchived(): Task[] {
    return this.tasks.listArchived();
  }

  transition(
    id: string,
    to: TaskStatus,
    opts: { actor: string; reason?: string; waitingKind?: WaitingKind },
  ): Task {
    const task = this.tasks.getById(id);
    if (!canTransition(task.status, to)) {
      throw new InvalidTransitionError(task.status, to);
    }
    const updated = this.tasks.updateStatus(id, to, opts.waitingKind ?? null);
    this.events.append({
      event: "TASK_STATUS_CHANGED",
      taskId: id,
      actor: opts.actor,
      data: { from: task.status, to, reason: opts.reason, waitingKind: updated.waitingKind ?? undefined },
    });
    return updated;
  }

  changePriority(id: string, priority: TaskPriority, opts: { actor: string; reason?: string }): Task {
    const task = this.tasks.getById(id);
    const updated = this.tasks.updatePriority(id, priority);
    this.events.append({
      event: "TASK_PRIORITY_CHANGED",
      taskId: id,
      actor: opts.actor,
      data: { from: task.priority, to: priority, reason: opts.reason },
    });
    return updated;
  }

  cancel(id: string, opts: { actor: string; reason?: string }): Task {
    const updated = this.transition(id, "CANCELLED", opts);
    this.events.append({
      event: "TASK_CANCELLED",
      taskId: id,
      actor: opts.actor,
      data: { reason: opts.reason },
    });
    return updated;
  }

  archive(id: string, opts: { actor: string; reason?: string }): Task {
    const updated = this.tasks.archive(id);
    this.events.append({
      event: "TASK_ARCHIVED",
      taskId: id,
      actor: opts.actor,
      data: { reason: opts.reason },
    });
    return updated;
  }

  unarchive(id: string, opts: { actor: string; reason?: string }): Task {
    const updated = this.tasks.unarchive(id);
    this.events.append({
      event: "TASK_UNARCHIVED",
      taskId: id,
      actor: opts.actor,
      data: { reason: opts.reason },
    });
    return updated;
  }

  reopen(id: string, opts: { actor: string; reason?: string }): Task {
    const task = this.tasks.getById(id);
    const updated = this.tasks.updateStatus(id, "ANALYZING");
    this.events.append({
      event: "TASK_REOPENED",
      taskId: id,
      actor: opts.actor,
      data: { from: task.status, to: "ANALYZING", reason: opts.reason },
    });
    return updated;
  }

  /** Resolves conflicting instructions for a task and records how the conflict was settled. */
  resolveInstructions(
    id: string,
    instructions: Instruction[],
    opts: { actor: string },
  ): ResolvedInstruction[] {
    this.events.append({
      event: "INSTRUCTION_RECEIVED",
      taskId: id,
      actor: opts.actor,
      data: { instructions },
    });
    const resolved = resolveInstructions(instructions);
    this.events.append({
      event: "INSTRUCTION_RESOLVED",
      taskId: id,
      actor: opts.actor,
      data: { resolved },
    });
    return resolved;
  }
}
