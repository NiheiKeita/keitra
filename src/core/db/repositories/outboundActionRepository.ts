import type { KeitraDatabase } from "../connection.js";

export const OUTBOUND_KINDS = ["create_pr"] as const;
export type OutboundKind = (typeof OUTBOUND_KINDS)[number];
export type OutboundStatus = "proposed" | "approved" | "denied" | "executing" | "executed" | "failed";

export interface OutboundActionRecord {
  id: number;
  taskId: string;
  kind: OutboundKind;
  payloadJson: string;
  payloadHash: string;
  status: OutboundStatus;
  proposedBy: string;
  approvedHash: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: number;
  task_id: string;
  kind: string;
  payload_json: string;
  payload_hash: string;
  status: string;
  proposed_by: string;
  approved_hash: string | null;
  decided_by: string | null;
  decided_at: string | null;
  result_json: string | null;
  created_at: string;
  updated_at: string;
}

function toRecord(row: Row): OutboundActionRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind as OutboundKind,
    payloadJson: row.payload_json,
    payloadHash: row.payload_hash,
    status: row.status as OutboundStatus,
    proposedBy: row.proposed_by,
    approvedHash: row.approved_hash,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    result: row.result_json ? (JSON.parse(row.result_json) as Record<string, unknown>) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`;

export class OutboundActionRepository {
  constructor(private readonly db: KeitraDatabase) {}

  create(input: {
    taskId: string;
    kind: OutboundKind;
    payloadJson: string;
    payloadHash: string;
    proposedBy: string;
  }): OutboundActionRecord {
    const result = this.db
      .prepare(
        `INSERT INTO outbound_actions (task_id, kind, payload_json, payload_hash, proposed_by)
         VALUES (@taskId, @kind, @payloadJson, @payloadHash, @proposedBy)`,
      )
      .run(input);
    return this.getById(Number(result.lastInsertRowid));
  }

  getById(id: number): OutboundActionRecord {
    const row = this.db.prepare(`SELECT * FROM outbound_actions WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new Error(`outbound action ${id} not found`);
    return toRecord(row);
  }

  listByTask(taskId: string): OutboundActionRecord[] {
    return (
      this.db.prepare(`SELECT * FROM outbound_actions WHERE task_id = ? ORDER BY id ASC`).all(taskId) as Row[]
    ).map(toRecord);
  }

  listByStatus(status: OutboundStatus): OutboundActionRecord[] {
    return (
      this.db.prepare(`SELECT * FROM outbound_actions WHERE status = ? ORDER BY id ASC`).all(status) as Row[]
    ).map(toRecord);
  }

  /** Compare-and-set on status, so two approvals racing can't both win. */
  decide(
    id: number,
    from: OutboundStatus,
    to: "approved" | "denied",
    decidedBy: string,
    approvedHash: string | null,
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE outbound_actions SET status = @to, decided_by = @decidedBy, decided_at = ${NOW},
         approved_hash = @approvedHash, updated_at = ${NOW}
         WHERE id = @id AND status = @from`,
      )
      .run({ id, from, to, decidedBy, approvedHash });
    return result.changes === 1;
  }

  /** Compare-and-set; used to claim an approved action so it can't run twice. */
  setStatus(id: number, from: OutboundStatus, to: OutboundStatus): boolean {
    return (
      this.db
        .prepare(`UPDATE outbound_actions SET status = @to, updated_at = ${NOW} WHERE id = @id AND status = @from`)
        .run({ id, from, to }).changes === 1
    );
  }

  finish(id: number, from: OutboundStatus, to: "executed" | "failed", result: Record<string, unknown>): boolean {
    const updated = this.db
      .prepare(
        `UPDATE outbound_actions SET status = @to, result_json = @resultJson, updated_at = ${NOW}
         WHERE id = @id AND status = @from`,
      )
      .run({ id, from, to, resultJson: JSON.stringify(result) });
    return updated.changes === 1;
  }
}
