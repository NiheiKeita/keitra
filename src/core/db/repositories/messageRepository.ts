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
  // Prepared once: listByTaskId runs on every TUI poll tick.
  private readonly listByTaskIdStmt;

  constructor(private readonly db: KeitraDatabase) {
    this.listByTaskIdStmt = db.prepare(`SELECT * FROM messages WHERE task_id = ? ORDER BY id ASC`);
  }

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

  /** Replace a message's content (used to stream an agent reply as it arrives). */
  updateContent(id: number, content: string): void {
    this.db.prepare(`UPDATE messages SET content = @content WHERE id = @id`).run({ id, content });
  }

  listByTaskId(taskId: string): Message[] {
    const rows = this.listByTaskIdStmt.all(taskId) as MessageRow[];
    return rows.map(toMessage);
  }
}
