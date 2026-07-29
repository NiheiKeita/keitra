import type { KeitraDatabase } from "../connection.js";

export type ApprovalStatus = "pending" | "granted" | "denied";

export interface Approval {
  id: number;
  taskId: string;
  request: Record<string, unknown>;
  status: ApprovalStatus;
  decidedAt: string | null;
  createdAt: string;
}

interface ApprovalRow {
  id: number;
  task_id: string;
  request_json: string;
  status: string;
  decided_at: string | null;
  created_at: string;
}

function toApproval(row: ApprovalRow): Approval {
  return {
    id: row.id,
    taskId: row.task_id,
    request: JSON.parse(row.request_json) as Record<string, unknown>,
    status: row.status as ApprovalStatus,
    decidedAt: row.decided_at,
    createdAt: row.created_at,
  };
}

export class ApprovalRepository {
  constructor(private readonly db: KeitraDatabase) {}

  create(taskId: string, request: Record<string, unknown>): Approval {
    const result = this.db
      .prepare(`INSERT INTO approvals (task_id, request_json) VALUES (@taskId, @requestJson)`)
      .run({ taskId, requestJson: JSON.stringify(request) });
    return this.getById(Number(result.lastInsertRowid));
  }

  getById(id: number): Approval {
    const row = this.db.prepare(`SELECT * FROM approvals WHERE id = ?`).get(id) as
      | ApprovalRow
      | undefined;
    if (!row) throw new Error(`approval ${id} not found`);
    return toApproval(row);
  }

  decide(id: number, status: "granted" | "denied"): Approval {
    this.db
      .prepare(
        `UPDATE approvals SET status = @status, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = @id`,
      )
      .run({ id, status });
    return this.getById(id);
  }

  countPending(taskId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as count FROM approvals WHERE task_id = ? AND status = 'pending'`)
      .get(taskId) as { count: number };
    return row.count;
  }

  listPending(taskId: string): Approval[] {
    const rows = this.db
      .prepare(`SELECT * FROM approvals WHERE task_id = ? AND status = 'pending' ORDER BY id ASC`)
      .all(taskId) as ApprovalRow[];
    return rows.map(toApproval);
  }
}
