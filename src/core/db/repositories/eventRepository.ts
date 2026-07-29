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
  constructor(private readonly db: KeitraDatabase) {}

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
    const rows = this.db
      .prepare(`SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC`)
      .all(taskId) as TaskEventRow[];
    return rows.map(toTaskEvent);
  }
}
