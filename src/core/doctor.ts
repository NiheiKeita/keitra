import { execFileSync } from "node:child_process";
import { openDatabase } from "./db/connection.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

function checkNodeVersion(): DoctorCheck {
  const major = Number(process.versions.node.split(".")[0]);
  return {
    name: "Node.js version",
    ok: major >= 20,
    detail: `v${process.versions.node} (>= 20 required)`,
  };
}

function checkCommandOnPath(command: string): DoctorCheck {
  try {
    const path = execFileSync("which", [command], { encoding: "utf-8" }).trim();
    return { name: `${command} CLI`, ok: true, detail: path };
  } catch {
    return { name: `${command} CLI`, ok: false, detail: "not found on PATH" };
  }
}

function checkDatabase(dbPath: string): DoctorCheck {
  try {
    const db = openDatabase(dbPath);
    db.prepare("SELECT 1").get();
    db.close();
    return { name: "SQLite database", ok: true, detail: dbPath };
  } catch (err) {
    return {
      name: "SQLite database",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export function runDoctor(dbPath: string): DoctorCheck[] {
  return [checkNodeVersion(), checkCommandOnPath("claude"), checkDatabase(dbPath)];
}
