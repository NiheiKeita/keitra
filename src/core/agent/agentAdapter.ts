import type { SessionUpdate } from "./acpSchemas.js";

export interface AgentCapabilities {
  protocolVersion: number;
  agentName: string;
  agentVersion?: string;
}

/** An MCP server (stdio) handed to the agent's session, as ACP's session/new takes it. */
export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface SessionOptions {
  cwd: string;
  /** Only the secretary's chat session gets any; worker sessions get none. */
  mcpServers?: McpServerConfig[];
}

export interface PromptResult {
  stopReason: string;
}

export type PermissionOption = {
  optionId: string;
  /** e.g. "allow_always" | "allow_once" | "reject_once" — see docs/acp-observed-schema.md #6. */
  kind?: string;
  name?: string;
  [key: string]: unknown;
};

export interface PermissionRequest {
  options: PermissionOption[];
  sessionId?: string;
  toolCall?: {
    toolCallId: string;
    title?: string;
    rawInput?: { command?: string; [key: string]: unknown };
    [key: string]: unknown;
  };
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
