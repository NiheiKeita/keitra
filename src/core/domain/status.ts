export const TASK_STATUSES = [
  "QUEUED",
  "ANALYZING",
  "PREPARING",
  "WORKING",
  "TESTING",
  "REVIEWING",
  "WAITING_USER",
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
  WAITING_USER: ["WORKING", "ANALYZING", "PAUSED", "CANCELLED"],
  PAUSED: ["WORKING", "ANALYZING", "CANCELLED"],
  DONE: [],
  FAILED: ["QUEUED"],
  CANCELLED: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(status: TaskStatus): boolean {
  return TRANSITIONS[status].length === 0;
}
