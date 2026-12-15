import type { KeitraDatabase } from "../connection.js";
import type { NewTaskEvent, TaskEvent } from "../../domain/event.js";

interface TaskEventRow {
  id: number;
  event: string;
  task_id: string;
  actor: string;
  target: string | null;
  timestamp: string;
  data_json: string;
}

function toTaskEvent(row: TaskEventRow): TaskEvent {
  return {
    id: row.id,
    event: row.event as TaskEvent["event"],
    taskId: row.task_id,
    actor: row.actor,
    target: row.target,
    timestamp: row.timestamp,
    data: JSON.parse(row.data_json) as Record<string, unknown>,
  };
}

export class EventRepository {
  // Prepared once: listByTaskId/listRecentByTaskId run on every TUI poll tick.
  private readonly listByTaskIdStmt;
  private readonly listRecentByTaskIdStmt;

  constructor(private readonly db: KeitraDatabase) {
    this.listByTaskIdStmt = db.prepare(`SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC`);
    this.listRecentByTaskIdStmt = db.prepare(
      `SELECT * FROM (
         SELECT * FROM task_events WHERE task_id = ? ORDER BY id DESC LIMIT ?
       ) ORDER BY id ASC`,
    );
  }

  append(event: NewTaskEvent): TaskEvent {
    const stmt = this.db.prepare(
      `INSERT INTO task_events (event, task_id, actor, target, data_json)
       VALUES (@event, @taskId, @actor, @target, @dataJson)`,
    );
    const result = stmt.run({
      event: event.event,
      taskId: event.taskId,
      actor: event.actor,
      target: event.target ?? null,
      dataJson: JSON.stringify(event.data ?? {}),
    });
    return this.getById(Number(result.lastInsertRowid));
  }

  getById(id: number): TaskEvent {
    const row = this.db
      .prepare(`SELECT * FROM task_events WHERE id = ?`)
      .get(id) as TaskEventRow | undefined;
    if (!row) {
      throw new Error(`task_event ${id} not found`);
    }
    return toTaskEvent(row);
  }

  listByTaskId(taskId: string): TaskEvent[] {
    const rows = this.listByTaskIdStmt.all(taskId) as TaskEventRow[];
    return rows.map(toTaskEvent);
  }

  /** The newest `limit` events for a task, oldest first. */
  /** Events of any task after `afterId`, oldest first; keitrad's notification cursor. */
  listSince(afterId: number, limit = 200): TaskEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM task_events WHERE id > ? ORDER BY id ASC LIMIT ?`)
      .all(afterId, limit) as TaskEventRow[];
    return rows.map(toTaskEvent);
  }

  latestId(): number {
    const row = this.db.prepare(`SELECT MAX(id) AS id FROM task_events`).get() as { id: number | null };
    return row.id ?? 0;
  }

  listRecentByTaskId(taskId: string, limit: number): TaskEvent[] {
    const rows = this.listRecentByTaskIdStmt.all(taskId, limit) as TaskEventRow[];
    return rows.map(toTaskEvent);
  }
}
