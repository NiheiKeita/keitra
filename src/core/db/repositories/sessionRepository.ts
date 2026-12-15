import { randomUUID } from "node:crypto";
import type { KeitraDatabase } from "../connection.js";
import type { AgentSession, AgentSessionStatus, NewAgentSession } from "../../domain/task.js";

interface AgentSessionRow {
  id: string;
  task_id: string;
  agent: string;
  pid: number | null;
  status: string;
  started_at: string;
  ended_at: string | null;
}

function toAgentSession(row: AgentSessionRow): AgentSession {
  return {
    id: row.id,
    taskId: row.task_id,
    agent: row.agent as AgentSession["agent"],
    pid: row.pid,
    status: row.status as AgentSessionStatus,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

export class SessionRepository {
  // Prepared once: listByTaskId runs on every TUI poll tick.
  private readonly listByTaskIdStmt;

  constructor(private readonly db: KeitraDatabase) {
    this.listByTaskIdStmt = db.prepare(
      `SELECT * FROM agent_sessions WHERE task_id = ? ORDER BY started_at ASC`,
    );
  }

  create(input: NewAgentSession): AgentSession {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO agent_sessions (id, task_id, agent, pid) VALUES (@id, @taskId, @agent, @pid)`,
      )
      .run({ id, taskId: input.taskId, agent: input.agent, pid: input.pid ?? null });
    return this.getById(id);
  }

  getById(id: string): AgentSession {
    const row = this.db.prepare(`SELECT * FROM agent_sessions WHERE id = ?`).get(id) as
      | AgentSessionRow
      | undefined;
    if (!row) throw new Error(`agent_session ${id} not found`);
    return toAgentSession(row);
  }

  updateStatus(id: string, status: AgentSessionStatus): AgentSession {
    const endedAt = status === "stopped" || status === "crashed" ? new Date().toISOString() : null;
    this.db
      .prepare(
        `UPDATE agent_sessions SET status = @status, ended_at = COALESCE(@endedAt, ended_at) WHERE id = @id`,
      )
      .run({ id, status, endedAt });
    return this.getById(id);
  }

  listByTaskId(taskId: string): AgentSession[] {
    const rows = this.listByTaskIdStmt.all(taskId) as AgentSessionRow[];
    return rows.map(toAgentSession);
  }

  /** Sessions still occupying a "slot" (spawned but not yet stopped/crashed). */
  countActive(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as count FROM agent_sessions WHERE status IN ('starting', 'running')`)
      .get() as { count: number };
    return row.count;
  }

  countActiveForRepository(repositoryId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as count FROM agent_sessions s
         JOIN tasks t ON t.id = s.task_id
         WHERE s.status IN ('starting', 'running') AND t.repository_id = ?`,
      )
      .get(repositoryId) as { count: number };
    return row.count;
  }
}
