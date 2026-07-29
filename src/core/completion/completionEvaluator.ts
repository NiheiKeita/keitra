export interface CompletionSignals {
  /** The stopReason from the working agent's final session/prompt response. */
  stopReason: string;
  /** null when the repository has no test_command configured. */
  testResult: { passed: boolean } | null;
  /** Unresolved (still "pending") approvals for this task. Should normally be 0 by the time this runs. */
  pendingApprovals: number;
  /** Files the agent changed that match the repository's forbidden_paths patterns. */
  forbiddenFilesChanged: string[];
}

export type CompletionOutcome =
  | { status: "DONE" }
  | { status: "FAILED"; reason: string }
  | { status: "WAITING_USER"; reason: string };

/**
 * Decides what a task's status should become after one working-agent turn.
 * Order matters: an unresolved approval always means "not done yet, waiting
 * on the user" — being stuck waiting for input must never be read as
 * completion, even if the turn's stopReason looks like a normal end.
 */
export function evaluateCompletion(signals: CompletionSignals): CompletionOutcome {
  if (signals.pendingApprovals > 0) {
    return {
      status: "WAITING_USER",
      reason: `${signals.pendingApprovals} approval(s) still pending`,
    };
  }
  if (signals.forbiddenFilesChanged.length > 0) {
    return {
      status: "FAILED",
      reason: `changed forbidden path(s): ${signals.forbiddenFilesChanged.join(", ")}`,
    };
  }
  if (signals.stopReason !== "end_turn") {
    return { status: "FAILED", reason: `turn did not end normally (stopReason=${signals.stopReason})` };
  }
  if (signals.testResult && !signals.testResult.passed) {
    return { status: "FAILED", reason: "required test_command failed" };
  }
  return { status: "DONE" };
}
