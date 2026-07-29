import type { SessionUpdate } from "./acpSchemas.js";

export interface AgentCapabilities {
  protocolVersion: number;
  agentName: string;
  agentVersion?: string;
}

export interface SessionOptions {
  cwd: string;
}

export interface PromptResult {
  stopReason: string;
}

export type PermissionOption = { optionId: string; [key: string]: unknown };

export interface PermissionRequest {
  options: PermissionOption[];
  [key: string]: unknown;
}

export type PermissionDecision = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export interface AgentAdapter {
  initialize(): Promise<AgentCapabilities>;
  newSession(opts: SessionOptions): Promise<{ sessionId: string }>;
  prompt(sessionId: string, message: string): Promise<PromptResult>;
  onUpdate(sessionId: string, handler: (u: SessionUpdate) => void): void;
  onPermissionRequest(handler: (req: PermissionRequest) => Promise<PermissionDecision>): void;
  /** Switches the session's mode (e.g. "plan" for read-only, "default"). See docs/acp-observed-schema.md #6. */
  setMode(sessionId: string, modeId: string): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  stop(): Promise<void>;
}
