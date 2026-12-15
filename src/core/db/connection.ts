import Database from "better-sqlite3";
import { readFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA_PATH = join(dirname(fileURLToPath(import.meta.url)), "schema.sql");

export type KeitraDatabase = Database.Database;

export function openDatabase(dbPath: string): KeitraDatabase {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const schema = readFileSync(SCHEMA_PATH, "utf-8");
  db.exec(schema);
  ensureMigrations(db);
  return db;
}

function ensureMigrations(db: KeitraDatabase): void {
  const taskColumns = db
    .prepare(`PRAGMA table_info(tasks)`)
    .all() as Array<{ name: string }>;
  if (!taskColumns.some((column) => column.name === "archived_at")) {
    db.exec(`ALTER TABLE tasks ADD COLUMN archived_at TEXT`);
  }
  if (!taskColumns.some((column) => column.name === "waiting_kind")) {
    db.exec(`ALTER TABLE tasks ADD COLUMN waiting_kind TEXT`);
  }
  if (!taskColumns.some((column) => column.name === "owner_pid")) {
    db.exec(`ALTER TABLE tasks ADD COLUMN owner_pid INTEGER`);
  }
  // Lives here rather than in schema.sql because databases created before
  // `archived_at` existed only get that column from the ALTER above.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_active ON tasks(archived_at, created_at)`);
}

/**
 * A cheap token that changes whenever the database contents may have
 * changed: `PRAGMA data_version` moves when *another* connection (e.g. a
 * background `keitra task:run` process) commits, and `total_changes()` moves
 * when this connection writes. Pollers compare it between ticks to skip
 * re-querying (and re-rendering) when nothing happened.
 */
export function createDataVersionReader(db: KeitraDatabase): () => string {
  const dataVersion = db.prepare(`PRAGMA data_version`).pluck();
  const totalChanges = db.prepare(`SELECT total_changes()`).pluck();
  return () => `${String(dataVersion.get())}:${String(totalChanges.get())}`;
}
