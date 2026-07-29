import type { KeitraDatabase } from "../connection.js";
import type { Message, NewMessage } from "../../domain/task.js";

interface MessageRow {
  id: number;
  task_id: string;
  session_id: string | null;
  role: string;
  content: string;
  created_at: string;
}

function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    taskId: row.task_id,
    sessionId: row.session_id,
    role: row.role as Message["role"],
    content: row.content,
    createdAt: row.created_at,
  };
}

export class MessageRepository {
  constructor(private readonly db: KeitraDatabase) {}

  append(message: NewMessage): Message {
    const result = this.db
      .prepare(
        `INSERT INTO messages (task_id, session_id, role, content)
         VALUES (@taskId, @sessionId, @role, @content)`,
      )
      .run({
        taskId: message.taskId,
        sessionId: message.sessionId ?? null,
        role: message.role,
        content: message.content,
      });
    const row = this.db
      .prepare(`SELECT * FROM messages WHERE id = ?`)
      .get(Number(result.lastInsertRowid)) as MessageRow;
    return toMessage(row);
  }

  listByTaskId(taskId: string): Message[] {
    const rows = this.db
      .prepare(`SELECT * FROM messages WHERE task_id = ? ORDER BY id ASC`)
      .all(taskId) as MessageRow[];
    return rows.map(toMessage);
  }
}
