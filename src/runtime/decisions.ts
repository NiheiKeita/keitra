import type { KeitraCore } from "../core/keitraCore.js";
import { daemonPaths, daemonRunning, sendDaemonRequest } from "../daemon/daemonClient.js";

/**
 * The user's own approval of a proposed push/PR, then running it: through
 * keitrad when it's up (so closing the screen can't cut a push half-way),
 * otherwise in this process. Only ever called from a user's key press or
 * command in the CLI/TUI.
 */
export async function approveOutbound(core: KeitraCore, id: number): Promise<string> {
  const action = core.outbound.get(id);
  if (action.status === "proposed") core.outbound.approve(id, "user");
  else if (action.status !== "approved") return `#${id} は ${action.status} なので実行できません`;
  const paths = daemonPaths(core.paths.dataDir);
  if (daemonRunning(paths)) {
    const reply = await sendDaemonRequest(paths, { type: "execute_outbound", id });
    if (reply?.ok) return `#${id} を承認しました。pushとPR作成を実行しています`;
    if (reply) return reply.error;
  }
  const result = await core.outbound.execute(id);
  return result.status === "executed" ? `PRを作成しました: ${result.url}` : `PRを作れませんでした: ${result.message}`;
}

export function declineOutbound(core: KeitraCore, id: number, reason = "declined by the user"): string {
  core.outbound.deny(id, "user", reason);
  return `#${id} のpush/PRを見送りました。結果は手元に残っています`;
}

/** Lines describing a proposed push/PR in full. */
export function outboundDetailLines(core: KeitraCore, id: number): string[] {
  const action = core.outbound.get(id);
  const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
  return [
    `push/PR #${action.id} [${action.status}]`,
    `${String(payload.remote)}/${String(payload.branch)} -> ${String(payload.base)}${payload.draft ? " (draft)" : ""}`,
    `commit: ${String(payload.headCommit)}`,
    `title: ${String(payload.title)}`,
    "",
    ...String(payload.body).split(/\r?\n/),
    "",
    `差分の全文: keitra task:diff ${action.taskId}`,
  ];
}
