import type { TaskStatus } from "./status.js";

export const EVENT_TYPES = [
  "TASK_CREATED",
  "TASK_STATUS_CHANGED",
  "TASK_PRIORITY_CHANGED",
  "TASK_CANCELLED",
  "TASK_ARCHIVED",
  "TASK_UNARCHIVED",
  "TASK_REOPENED",
  "TASK_QUEUED_FOR_CAPACITY",
  "SECRETARY_PLAN_CREATED",
  "SECRETARY_PLAN_RETRIED",
  "SECRETARY_PLAN_FAILED",
  "INSTRUCTION_RECEIVED",
  "INSTRUCTION_RESOLVED",
  "SKILL_ATTACHED",
  "SKILL_DETACHED",
  "AGENT_SESSION_STARTED",
  "AGENT_SESSION_ENDED",
  "AGENT_MESSAGE_SENT",
  "AGENT_MESSAGE_RECEIVED",
  "COMMAND_EXECUTED",
  "TEST_RESULT_RECORDED",
  "APPROVAL_REQUESTED",
  "APPROVAL_GRANTED",
  "APPROVAL_DENIED",
  "WORKTREE_CREATED",
  "WORKTREE_REMOVED",
  "COMPLETION_SUMMARY_CREATED",
  "NOTIFICATION_SENT",
  "CONTAINER_CREATED",
  "CONTAINER_REMOVED",
  "WORKSPACE_PREPARED",
  "SETUP_COMMAND_FINISHED",
  "BUNDLE_IMPORTED",
  "BUNDLE_REJECTED",
  "VERIFICATION_RESULT",
  "AUTO_RETRY_STARTED",
  "REVIEW_REQUESTED",
  "REVIEW_RESULT",
  "OUTBOUND_ACTION_PROPOSED",
  "OUTBOUND_ACTION_APPROVED",
  "OUTBOUND_ACTION_DENIED",
  "OUTBOUND_ACTION_EXECUTED",
  "OUTBOUND_ACTION_FAILED",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export interface TaskEvent {
  id: number;
  event: EventType;
  taskId: string;
  actor: string;
  target: string | null;
  timestamp: string;
  data: Record<string, unknown>;
}

export interface NewTaskEvent {
  event: EventType;
  taskId: string;
  actor: string;
  target?: string | null;
  data?: Record<string, unknown>;
}

export interface TaskStatusChangedData {
  from: TaskStatus;
  to: TaskStatus;
  reason?: string;
  [key: string]: unknown;
}
