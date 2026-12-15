import type { KeitraDatabase } from "../connection.js";

export type ContainerPurpose = "worker" | "verify";
export type ContainerStatus = "created" | "running" | "removed";

export interface ContainerRecord {
  id: number;
  taskId: string;
  name: string;
  image: string;
  purpose: ContainerPurpose;
  status: ContainerStatus;
  baseCommit: string | null;
  createdAt: string;
  removedAt: string | null;
}

interface ContainerRow {
  id: number;
  task_id: string;
  name: string;
  image: string;
  purpose: string;
  status: string;
  base_commit: string | null;
  created_at: string;
  removed_at: string | null;
}

function toRecord(row: ContainerRow): ContainerRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    name: row.name,
    image: row.image,
    purpose: row.purpose as ContainerPurpose,
    status: row.status as ContainerStatus,
    baseCommit: row.base_commit,
    createdAt: row.created_at,
    removedAt: row.removed_at,
  };
}

export class ContainerRepository {
  constructor(private readonly db: KeitraDatabase) {}

  create(input: {
    taskId: string;
    name: string;
    image: string;
    purpose: ContainerPurpose;
    baseCommit?: string | null;
  }): ContainerRecord {
    const result = this.db
      .prepare(
        `INSERT INTO containers (task_id, name, image, purpose, base_commit)
         VALUES (@taskId, @name, @image, @purpose, @baseCommit)`,
      )
      .run({ ...input, baseCommit: input.baseCommit ?? null });
    return this.getById(Number(result.lastInsertRowid));
  }

  getById(id: number): ContainerRecord {
    const row = this.db.prepare(`SELECT * FROM containers WHERE id = ?`).get(id) as ContainerRow | undefined;
    if (!row) throw new Error(`container record ${id} not found`);
    return toRecord(row);
  }

  /** The task's live worker container, if any. */
  activeWorker(taskId: string): ContainerRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM containers WHERE task_id = ? AND purpose = 'worker' AND status != 'removed'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(taskId) as ContainerRow | undefined;
    return row ? toRecord(row) : null;
  }

  /** The task's most recent worker, removed or not (its base commit outlives the container). */
  latestWorker(taskId: string): ContainerRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM containers WHERE task_id = ? AND purpose = 'worker' ORDER BY id DESC LIMIT 1`)
      .get(taskId) as ContainerRow | undefined;
    return row ? toRecord(row) : null;
  }

  listActive(): ContainerRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM containers WHERE status != 'removed' ORDER BY id ASC`)
      .all() as ContainerRow[];
    return rows.map(toRecord);
  }

  setStatus(id: number, status: ContainerStatus): ContainerRecord {
    this.db
      .prepare(
        `UPDATE containers SET status = @status,
         removed_at = CASE WHEN @status = 'removed' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE removed_at END
         WHERE id = @id`,
      )
      .run({ id, status });
    return this.getById(id);
  }

  setBaseCommit(id: number, baseCommit: string): ContainerRecord {
    this.db.prepare(`UPDATE containers SET base_commit = ? WHERE id = ?`).run(baseCommit, id);
    return this.getById(id);
  }
}
