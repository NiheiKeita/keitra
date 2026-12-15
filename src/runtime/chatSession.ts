import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import type { KeitraCore } from "../core/keitraCore.js";
import { daemonPaths, sendDaemonRequest } from "../daemon/daemonClient.js";
import type { EnsureDaemonResult } from "./daemonControl.js";

/** The top of the git repository `dir` is in, or null when it isn't in one. */
export function gitTopLevel(dir: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

/** Why the secretary can't take messages, in words for the chat screen, or null when it can. */
export function chatUnavailableReason(daemon: EnsureDaemonResult): string | null {
  if (!daemon.ok) return `Keitraの裏の処理（keitrad）が起動しませんでした。ログ: ${daemon.logPath}`;
  if (!daemon.chat) {
    return "この keitrad は会話なしで動いています（--no-chat）。`keitra daemon stop` のあと、もう一度 keitra と打ってください。";
  }
  return null;
}

/** Hands a line to keitrad's secretary; returns an error to show, or null. */
export async function sendToSecretary(core: KeitraCore, text: string, repoPath: string | null): Promise<string | null> {
  const reply = await sendDaemonRequest(daemonPaths(core.paths.dataDir), {
    type: "chat",
    message: text,
    ...(repoPath ? { repoPath } : {}),
  });
  if (!reply) return "Keitraの裏の処理（keitrad）に届きませんでした。keitra と打ち直すと起動し直します。";
  if (!reply.ok) return reply.error;
  return null;
}

export function registerRepo(core: KeitraCore, dir: string): { path: string; name: string } | null {
  const top = gitTopLevel(dir);
  if (!top) return null;
  const repo = core.repositories.ensure(top, basename(top));
  return { path: repo.path, name: repo.name };
}
