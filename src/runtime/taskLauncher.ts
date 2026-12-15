import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { KeitraCore } from "../core/keitraCore.js";
import { daemonPaths, daemonRunning, sendDaemonRequest } from "../daemon/daemonClient.js";
import { selfCommand } from "./selfCommand.js";

/** Starts `keitra task:run` as a detached process that outlives its parent; its output goes to a log. */
export function spawnTaskRunInBackground(
  repoPath: string,
  dataDir: string,
  logsDir: string,
  taskId: string,
  request: string,
): void {
  const { command, args } = selfCommand([
    "task:run",
    taskId,
    "--request",
    request,
    "--repo-path",
    repoPath,
    "--data-dir",
    dataDir,
  ]);
  mkdirSync(logsDir, { recursive: true });
  const logFd = openSync(join(logsDir, `task-run-${taskId}.log`), "a");
  try {
    const child = spawn(command, args, { detached: true, stdio: ["ignore", logFd, logFd] });
    child.unref();
  } finally {
    closeSync(logFd);
  }
}

/**
 * Hands a saved task's run to keitrad when it is running, so it survives the
 * caller and is settled if it dies; otherwise falls back to a detached
 * `task:run`.
 */
export async function launchTaskRun(
  core: KeitraCore,
  repoPath: string,
  taskId: string,
  request: string,
): Promise<{ ok: boolean; message: string }> {
  const paths = daemonPaths(core.paths.dataDir);
  if (daemonRunning(paths)) {
    const reply = await sendDaemonRequest(paths, { type: "run_task", taskId, request, repoPath });
    if (reply?.ok) return { ok: true, message: `keitrad is running task ${taskId}` };
    if (reply && !reply.ok) return { ok: false, message: reply.error };
  }
  spawnTaskRunInBackground(repoPath, core.paths.dataDir, core.paths.logsDir, taskId, request);
  return { ok: true, message: `started task ${taskId} in the background` };
}

/** Callback form of launchTaskRun for the TUI. */
export function startTaskRun(
  core: KeitraCore,
  repoPath: string,
  taskId: string,
  request: string,
  onStatus: (message: string) => void,
  onFailure: (err: unknown) => void,
): void {
  launchTaskRun(core, repoPath, taskId, request).then(
    (result) => onStatus(result.message),
    (err: unknown) => onFailure(err),
  );
}
