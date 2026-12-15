import { randomUUID } from "node:crypto";
import type { KeitraDatabase } from "../connection.js";

export interface RepositoryRecord {
  id: string;
  name: string;
  path: string;
  baseBranch: string;
}

interface RepositoryRow {
  id: string;
  name: string;
  path: string;
  base_branch: string;
}

function toRecord(row: RepositoryRow): RepositoryRecord {
  return { id: row.id, name: row.name, path: row.path, baseBranch: row.base_branch };
}

export class RepositoryRepository {
  constructor(private readonly db: KeitraDatabase) {}

  findByPath(path: string): RepositoryRecord | null {
    const row = this.db.prepare(`SELECT * FROM repositories WHERE path = ?`).get(path) as
      | RepositoryRow
      | undefined;
    return row ? toRecord(row) : null;
  }

  list(): RepositoryRecord[] {
    return (this.db.prepare(`SELECT * FROM repositories ORDER BY created_at ASC`).all() as RepositoryRow[]).map(toRecord);
  }

  getById(id: string): RepositoryRecord {
    const row = this.db.prepare(`SELECT * FROM repositories WHERE id = ?`).get(id) as RepositoryRow | undefined;
    if (!row) throw new Error(`repository ${id} not found`);
    return toRecord(row);
  }

  /** Returns the existing repository for `path`, registering a new one if needed. */
  ensure(path: string, name: string): RepositoryRecord {
    const existing = this.findByPath(path);
    if (existing) return existing;
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO repositories (id, name, path) VALUES (@id, @name, @path)`)
      .run({ id, name, path });
    return this.findByPath(path)!;
  }
}
