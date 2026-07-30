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
}
