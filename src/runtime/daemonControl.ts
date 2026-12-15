import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { daemonPaths, readDaemonPid, sendDaemonRequest } from "../daemon/daemonClient.js";
import { selfCommand } from "./selfCommand.js";

export interface EnsureDaemonResult {
  ok: boolean;
  pid?: number;
  /** True when this call started it. */
  started: boolean;
  /** Whether that keitrad hosts the secretary conversation. */
  chat: boolean;
  logPath: string;
}

/** Starts keitrad in the background unless one is already running for this data directory. */
export async function ensureDaemon(opts: {
  dataDir: string;
  skillsDir: string;
  chat?: boolean;
  /** Passed on as --data-dir only when the user gave one. */
  explicitDataDir?: string;
}): Promise<EnsureDaemonResult> {
  const paths = daemonPaths(opts.dataDir);
  if (readDaemonPid(paths)) {
    const reply = await sendDaemonRequest(paths, { type: "ping" }, 2000);
    if (reply?.ok) return { ok: true, pid: reply.pid, started: false, chat: Boolean(reply.chat), logPath: paths.logPath };
  }
  mkdirSync(dirname(paths.logPath), { recursive: true });
  const logFd = openSync(paths.logPath, "a");
  const args = ["daemon", "start", "--foreground", "--skills-dir", opts.skillsDir];
  if (opts.chat === false) args.push("--no-chat");
  if (opts.explicitDataDir) args.push("--data-dir", opts.explicitDataDir);
  const { command, args: argv } = selfCommand(args);
  try {
    const child = spawn(command, argv, { detached: true, stdio: ["ignore", logFd, logFd] });
    child.unref();
  } finally {
    closeSync(logFd);
  }
  for (let i = 0; i < 50; i++) {
    const reply = await sendDaemonRequest(paths, { type: "ping" }, 500);
    if (reply?.ok) return { ok: true, pid: reply.pid, started: true, chat: Boolean(reply.chat), logPath: paths.logPath };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { ok: false, started: false, chat: false, logPath: paths.logPath };
}
