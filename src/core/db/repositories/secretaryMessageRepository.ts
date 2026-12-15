import type { KeitraDatabase } from "../connection.js";

export type SecretaryRole = "user" | "secretary" | "system";

export interface SecretaryMessage {
  id: number;
  role: SecretaryRole;
  content: string;
  taskId: string | null;
  /** True while a secretary reply is still streaming in. */
  pending: boolean;
  createdAt: string;
}

interface Row {
  id: number;
  role: string;
  content: string;
  task_id: string | null;
  pending: number;
  created_at: string;
}

function toMessage(row: Row): SecretaryMessage {
  return {
    id: row.id,
    role: row.role as SecretaryRole,
    content: row.content,
    taskId: row.task_id,
    pending: row.pending === 1,
    createdAt: row.created_at,
  };
}

const MAX_CONTENT = 32_000;

export class SecretaryMessageRepository {
  private readonly recentStmt;

  constructor(private readonly db: KeitraDatabase) {
    this.recentStmt = db.prepare(
      `SELECT * FROM (SELECT * FROM secretary_messages ORDER BY id DESC LIMIT ?) ORDER BY id ASC`,
    );
  }

  append(input: { role: SecretaryRole; content: string; taskId?: string | null; pending?: boolean }): SecretaryMessage {
    const result = this.db
      .prepare(
        `INSERT INTO secretary_messages (role, content, task_id, pending) VALUES (@role, @content, @taskId, @pending)`,
      )
      .run({
        role: input.role,
        content: input.content.slice(0, MAX_CONTENT),
        taskId: input.taskId ?? null,
        pending: input.pending ? 1 : 0,
      });
    return this.getById(Number(result.lastInsertRowid));
  }

  /** Rewrites a reply while it streams in. */
  updateContent(id: number, content: string): void {
    this.db.prepare(`UPDATE secretary_messages SET content = ? WHERE id = ?`).run(content.slice(0, MAX_CONTENT), id);
  }

  /** Final text of a streamed reply. */
  finish(id: number, content: string): void {
    this.db
      .prepare(`UPDATE secretary_messages SET content = ?, pending = 0 WHERE id = ?`)
      .run(content.slice(0, MAX_CONTENT), id);
  }

  /** Replies left half-written by a process that died. */
  settlePending(note: string): number {
    return this.db
      .prepare(`UPDATE secretary_messages SET pending = 0, content = content || ? WHERE pending = 1`)
      .run(note).changes;
  }

  remove(id: number): void {
    this.db.prepare(`DELETE FROM secretary_messages WHERE id = ?`).run(id);
  }

  getById(id: number): SecretaryMessage {
    const row = this.db.prepare(`SELECT * FROM secretary_messages WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new Error(`secretary message ${id} not found`);
    return toMessage(row);
  }

  recent(limit: number): SecretaryMessage[] {
    return (this.recentStmt.all(limit) as Row[]).map(toMessage);
  }

  listAfter(id: number): SecretaryMessage[] {
    return (
      this.db.prepare(`SELECT * FROM secretary_messages WHERE id > ? ORDER BY id ASC`).all(id) as Row[]
    ).map(toMessage);
  }
}
