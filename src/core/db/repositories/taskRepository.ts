import { randomUUID } from "node:crypto";
import type { KeitraDatabase } from "../connection.js";
import type { NewTask, Task } from "../../domain/task.js";
import type { TaskStatus, WaitingKind } from "../../domain/status.js";

interface TaskRow {
  id: string;
  repository_id: string;
  title: string;
  description: string;
  status: string;
  waiting_kind: string | null;
  priority: string;
  agent: string;
  branch_name: string | null;
  worktree_path: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    repositoryId: row.repository_id,
    title: row.title,
    description: row.description,
    status: row.status as TaskStatus,
    waitingKind: row.status === "WAITING_USER" ? ((row.waiting_kind as WaitingKind | null) ?? "input") : null,
    priority: row.priority as Task["priority"],
    agent: row.agent as Task["agent"],
    branchName: row.branch_name,
    worktreePath: row.worktree_path,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class TaskRepository {
  // Prepared once: list() runs on every TUI poll tick.
  private readonly listStmt;

  constructor(private readonly db: KeitraDatabase) {
    this.listStmt = db.prepare(
      `SELECT * FROM tasks WHERE archived_at IS NULL ORDER BY created_at ASC`,
    );
  }

  create(input: NewTask): Task {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO tasks (id, repository_id, title, description, priority, agent)
         VALUES (@id, @repositoryId, @title, @description, @priority, @agent)`,
      )
      .run({
        id,
        repositoryId: input.repositoryId,
        title: input.title,
        description: input.description,
        priority: input.priority ?? "normal",
        agent: input.agent ?? "claude-code",
      });
    return this.getById(id);
  }

  getById(id: string): Task {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as
      | TaskRow
      | undefined;
    if (!row) {
      throw new Error(`task ${id} not found`);
    }
    return toTask(row);
  }

  tryGetById(id: string): Task | null {
    const row = this.db.prepare(`SELECT * FROM tasks WHERE id = ?`).get(id) as
      | TaskRow
      | undefined;
    return row ? toTask(row) : null;
  }

  list(): Task[] {
    const rows = this.listStmt.all() as TaskRow[];
    return rows.map(toTask);
  }

  listArchived(): Task[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE archived_at IS NOT NULL ORDER BY archived_at DESC`)
      .all() as TaskRow[];
    return rows.map(toTask);
  }

  updateStatus(id: string, status: TaskStatus, waitingKind: WaitingKind | null = null): Task {
    this.db
      .prepare(
        `UPDATE tasks SET status = @status, waiting_kind = @waitingKind, owner_pid = @ownerPid,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = @id`,
      )
      .run({
        id,
        status,
        waitingKind: status === "WAITING_USER" ? (waitingKind ?? "input") : null,
        ownerPid: process.pid,
      });
    return this.getById(id);
  }

  /** The pid of the process that last changed the task's status (null before keitrad existed). */
  ownerPidOf(id: string): number | null {
    const row = this.db.prepare(`SELECT owner_pid FROM tasks WHERE id = ?`).get(id) as
      | { owner_pid: number | null }
      | undefined;
    return row?.owner_pid ?? null;
  }

  updatePriority(id: string, priority: Task["priority"]): Task {
    this.db
      .prepare(
        `UPDATE tasks SET priority = @priority, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = @id`,
      )
      .run({ id, priority });
    return this.getById(id);
  }

  updateWorktree(id: string, branchName: string | null, worktreePath: string | null): Task {
    this.db
      .prepare(
        `UPDATE tasks SET branch_name = @branchName, worktree_path = @worktreePath,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = @id`,
      )
      .run({ id, branchName, worktreePath });
    return this.getById(id);
  }

  archive(id: string): Task {
    this.db
      .prepare(
        `UPDATE tasks SET archived_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = @id`,
      )
      .run({ id });
    return this.getById(id);
  }

  unarchive(id: string): Task {
    this.db
      .prepare(
        `UPDATE tasks SET archived_at = NULL,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = @id`,
      )
      .run({ id });
    return this.getById(id);
  }
}
