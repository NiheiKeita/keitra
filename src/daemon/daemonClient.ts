import { connect } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export interface DaemonPaths {
  socketPath: string;
  pidPath: string;
  logPath: string;
}

export function daemonPaths(dataDir: string): DaemonPaths {
  return {
    socketPath: join(dataDir, "keitrad.sock"),
    pidPath: join(dataDir, "keitrad.pid"),
    logPath: join(dataDir, "logs", "keitrad.log"),
  };
}

export const DaemonRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping") }),
  z.object({ type: z.literal("status") }),
  z.object({
    type: z.literal("run_task"),
    taskId: z.string().min(1),
    request: z.string().optional(),
    repoPath: z.string().optional(),
    reviewers: z.array(z.string()).optional(),
  }),
  /** Runs an action the user already approved (approval itself never goes through the socket). */
  z.object({ type: z.literal("execute_outbound"), id: z.number().int().positive() }),
  /** A message for the secretary; the reply lands in secretary_messages. */
  z.object({
    type: z.literal("chat"),
    message: z.string().min(1).max(16_000),
    /** The repository the user is talking from, so the secretary knows which one "this" is. */
    repoPath: z.string().max(4096).optional(),
  }),
  z.object({ type: z.literal("shutdown") }),
]);

export type DaemonRequest = z.infer<typeof DaemonRequestSchema>;

export type DaemonResponse =
  | { ok: true; pid: number; running?: string[]; queued?: number; message?: string; messageId?: number; chat?: boolean }
  | { ok: false; error: string };

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readDaemonPid(paths: DaemonPaths): number | null {
  if (!existsSync(paths.pidPath)) return null;
  const pid = Number(readFileSync(paths.pidPath, "utf8").trim());
  return isProcessAlive(pid) ? pid : null;
}

/** Cheap, synchronous: is a keitrad process alive for this data directory? */
export function daemonRunning(paths: DaemonPaths): boolean {
  return readDaemonPid(paths) !== null && existsSync(paths.socketPath);
}

/**
 * Sends one request and waits for its one-line reply. Resolves null when no
 * daemon answers (no socket, refused, timed out), so callers can fall back.
 */
export function sendDaemonRequest(
  paths: DaemonPaths,
  request: DaemonRequest,
  timeoutMs = 3000,
): Promise<DaemonResponse | null> {
  return new Promise((resolve) => {
    if (!existsSync(paths.socketPath)) return resolve(null);
    const socket = connect(paths.socketPath);
    let buffer = "";
    let settled = false;
    const finish = (value: DaemonResponse | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      try {
        finish(JSON.parse(buffer.slice(0, newline)) as DaemonResponse);
      } catch {
        finish({ ok: false, error: "unreadable reply from keitrad" });
      }
    });
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
  });
}
