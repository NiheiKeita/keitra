import type { TaskStatus, WaitingKind } from "./status.js";

export type TaskPriority = "low" | "normal" | "high" | "urgent";

export type AgentKind = "claude-code" | "codex";

export interface Task {
  id: string;
  repositoryId: string;
  title: string;
  description: string;
  status: TaskStatus;
  /** Set only while status is WAITING_USER. */
  waitingKind: WaitingKind | null;
  priority: TaskPriority;
  agent: AgentKind;
  branchName: string | null;
  worktreePath: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewTask {
  repositoryId: string;
  title: string;
  description: string;
  priority?: TaskPriority;
  agent?: AgentKind;
}

export interface Message {
  id: number;
  taskId: string;
  sessionId: string | null;
  role: "user" | "agent" | "secretary" | "system" | "reviewer";
  content: string;
  createdAt: string;
}

export interface NewMessage {
  taskId: string;
  sessionId?: string | null;
  role: Message["role"];
  content: string;
}

export type AgentSessionStatus = "starting" | "running" | "stopped" | "crashed";

export interface AgentSession {
  id: string;
  taskId: string;
  agent: AgentKind;
  pid: number | null;
  status: AgentSessionStatus;
  startedAt: string;
  endedAt: string | null;
}

export interface NewAgentSession {
  taskId: string;
  agent: AgentKind;
  pid?: number | null;
}
