import type { PermissionRequest } from "../agent/agentAdapter.js";

/** Read-only-ish commands that are safe to auto-approve without asking the user. */
export const DEFAULT_AUTO_APPROVE_PATTERNS: readonly string[] = [
  "^git status\\b",
  "^git diff\\b",
  "^git log\\b",
  "^ls\\b",
  "^cat\\b",
  "^echo\\b",
  "^pwd\\b",
  "^grep\\b",
];

export type ApprovalDecision = "auto_approve" | "needs_approval";

function commandFor(request: PermissionRequest): string | null {
  return request.toolCall?.rawInput?.command ?? null;
}

/**
 * Decides whether a permission request can be auto-approved (matches a
 * known-safe command pattern) or needs a human to decide. Non-Bash tool
 * calls (no `command` field) always need approval — we only have real
 * evidence for what Bash's rawInput looks like (see
 * docs/acp-observed-schema.md #6).
 */
export function decideApproval(
  request: PermissionRequest,
  patterns: readonly string[] = DEFAULT_AUTO_APPROVE_PATTERNS,
  opts: { runtime?: "host" | "container" } = {},
): ApprovalDecision {
  if (opts.runtime === "container") return decideContainerApproval(request);
  const command = commandFor(request);
  if (!command) return "needs_approval";
  const matches = patterns.some((pattern) => new RegExp(pattern).test(command));
  return matches ? "auto_approve" : "needs_approval";
}

/** Picks the "allow once" option if present, otherwise the first option. */
export function pickAllowOption(request: PermissionRequest): { optionId: string } | null {
  const allowOnce = request.options.find((o) => o.kind === "allow_once");
  if (allowOnce) return { optionId: allowOnce.optionId };
  return request.options[0] ? { optionId: request.options[0].optionId } : null;
}

/** Picks the "reject once" option if present, otherwise the last option. */
export function pickRejectOption(request: PermissionRequest): { optionId: string } | null {
  const rejectOnce = request.options.find((o) => o.kind === "reject_once");
  if (rejectOnce) return { optionId: rejectOnce.optionId };
  const last = request.options[request.options.length - 1];
  return last ? { optionId: last.optionId } : null;
}

/**
 * In a worker container the agent only reaches its own throwaway clone: no
 * remote, no credentials, no host files. So ordinary edits, builds, tests and
 * commits are approved without bothering the user. The hard command denylist
 * still runs first (in ApprovalService), and tool calls that reach outside
 * the container through an MCP server still need a human.
 */
export function decideContainerApproval(request: PermissionRequest): ApprovalDecision {
  const title = request.toolCall?.title ?? "";
  const toolName = typeof request.toolCall?.["toolName"] === "string" ? request.toolCall["toolName"] : "";
  if (/^mcp__/.test(title) || /^mcp__/.test(toolName)) return "needs_approval";
  return "auto_approve";
}
