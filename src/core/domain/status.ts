export const TASK_STATUSES = [
  "QUEUED",
  "ANALYZING",
  "PREPARING",
  "WORKING",
  "TESTING",
  "REVIEWING",
  "WAITING_USER",
  "PUBLISHING",
  "PAUSED",
  "DONE",
  "FAILED",
  "CANCELLED",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  QUEUED: ["ANALYZING", "CANCELLED"],
  ANALYZING: ["PREPARING", "FAILED", "CANCELLED"],
  PREPARING: ["WORKING", "FAILED", "CANCELLED"],
  WORKING: ["TESTING", "WAITING_USER", "PAUSED", "FAILED", "CANCELLED"],
  TESTING: ["REVIEWING", "WORKING", "FAILED", "CANCELLED"],
  REVIEWING: ["DONE", "WORKING", "WAITING_USER", "FAILED", "CANCELLED"],
  // DONE / PUBLISHING: the user decided on a proposed push/PR (deny keeps the result local).
  WAITING_USER: ["WORKING", "ANALYZING", "PAUSED", "PUBLISHING", "DONE", "CANCELLED"],
  PUBLISHING: ["DONE", "FAILED", "WAITING_USER"],
  PAUSED: ["WORKING", "ANALYZING", "CANCELLED"],
  DONE: [],
  FAILED: ["QUEUED"],
  CANCELLED: [],
};

/**
 * Why a WAITING_USER task waits: a question to answer, a result to look at,
 * or something to approve (a tool call, or a push/PR Keitra proposes).
 */
export const WAITING_KINDS = ["input", "review", "approval"] as const;
export type WaitingKind = (typeof WAITING_KINDS)[number];

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(status: TaskStatus): boolean {
  return TRANSITIONS[status].length === 0;
}
