import { execFileSync } from "node:child_process";
import { openDatabase } from "./db/connection.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  /** Set when the check failed but only matters for an optional feature. */
  optional?: boolean;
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

/**
 * Docker is only needed for `runtime: container` repositories, so a missing
 * Docker is reported but marked optional (it does not fail `doctor`).
 */
export function checkDocker(
  run: (args: string[]) => string = (args) =>
    execFileSync("docker", args, { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 }),
): DoctorCheck {
  try {
    const version = run(["version", "--format", "{{.Server.Version}}"]).trim();
    return { name: "Docker (container runtime)", ok: true, detail: `server ${version}` };
  } catch (err) {
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return {
      name: "Docker (container runtime)",
      ok: true,
      optional: true,
      detail: `unavailable, only needed for runtime: container (${message})`,
    };
  }
}

export function runDoctor(dbPath: string): DoctorCheck[] {
  return [checkNodeVersion(), checkCommandOnPath("claude"), checkDatabase(dbPath), checkDocker()];
}
