import { AcpClient } from "../acpClient.js";
import type {
  AgentAdapter,
  AgentCapabilities,
  PermissionDecision,
  PermissionRequest,
  PromptResult,
  SessionOptions,
} from "../agentAdapter.js";
import type { SessionUpdate } from "../acpSchemas.js";

export interface CodexAdapterOptions {
  command?: string;
  args?: string[];
}

interface PendingTurn {
  resolve: (result: PromptResult) => void;
}

/**
 * Adapts Codex's own "app-server protocol" (`codex app-server --stdio`) to
 * Keitra's AgentAdapter interface. This is NOT the Agent Client Protocol —
 * no ACP-compatible `codex-acp` bridge exists (verified; see
 * docs/codex-observed-schema.md). The method names, request/response shapes,
 * and turn-completion model all differ from ClaudeCodeAdapter; this class
 * absorbs those differences so the rest of Keitra (Secretary, SecretaryFlow,
 * ApprovalService, ...) can treat Codex like any other AgentAdapter.
 */
export class CodexAdapter implements AgentAdapter {
  private readonly client: AcpClient;
  private readonly updateHandlers = new Map<string, (u: SessionUpdate) => void>();
  private readonly pendingTurns = new Map<string, PendingTurn>();
  /** threadId -> the most recently started turn's id, so we know which pending turn a thread's notifications belong to. */
  private readonly activeTurnByThread = new Map<string, string>();
  private permissionHandler: ((req: PermissionRequest) => Promise<PermissionDecision>) | null = null;

  constructor(options: CodexAdapterOptions = {}) {
    this.client = new AcpClient({
      command: options.command ?? "codex",
      args: options.args ?? ["app-server", "--stdio"],
    });
    this.client.on("notification", (msg: { method: string; params?: unknown }) => {
      this.handleNotification(msg);
    });
    this.client.onServerRequest("execCommandApproval", async (params) => {
      return this.handleExecApproval(params as ExecCommandApprovalParams);
    });
    this.client.start();
  }

  private handleNotification(msg: { method: string; params?: unknown }): void {
    if (msg.method === "item/agentMessage/delta") {
      const params = msg.params as { threadId: string; delta: string };
      const handler = this.updateHandlers.get(params.threadId);
      handler?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: params.delta } });
      return;
    }
    if (msg.method === "turn/completed") {
      const params = msg.params as { threadId: string; turn: { id: string; status: string } };
      const turnId = this.activeTurnByThread.get(params.threadId);
      if (!turnId || turnId !== params.turn.id) return;
      const pending = this.pendingTurns.get(turnId);
      if (!pending) return;
      this.pendingTurns.delete(turnId);
      const stopReason = params.turn.status === "completed" ? "end_turn" : params.turn.status;
      pending.resolve({ stopReason });
    }
  }

  private async handleExecApproval(params: ExecCommandApprovalParams): Promise<{ decision: unknown }> {
    if (!this.permissionHandler) {
      return { decision: { denied: { rejection: "no permission handler registered" } } };
    }
    const request: PermissionRequest = {
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
      toolCall: {
        toolCallId: params.callId,
        title: params.command.join(" "),
        rawInput: { command: params.command.join(" ") },
      },
    };
    const decision = await this.permissionHandler(request);
    if (decision.outcome === "selected" && decision.optionId === "allow") {
      return { decision: "approved" };
    }
    return { decision: { denied: { rejection: "rejected by Keitra approval policy" } } };
  }

  async initialize(): Promise<AgentCapabilities> {
    await this.client.request("initialize", {
      clientInfo: { name: "keitra", version: "0.1.0" },
    });
    return { protocolVersion: 1, agentName: "codex" };
  }

  async newSession(opts: SessionOptions): Promise<{ sessionId: string }> {
    const raw = (await this.client.request("thread/start", { cwd: opts.cwd })) as {
      thread: { id: string };
    };
    return { sessionId: raw.thread.id };
  }

  async prompt(sessionId: string, message: string): Promise<PromptResult> {
    const raw = (await this.client.request("turn/start", {
      threadId: sessionId,
      input: [{ type: "text", text: message }],
    })) as { turn: { id: string } };
    const turnId = raw.turn.id;
    this.activeTurnByThread.set(sessionId, turnId);
    return new Promise<PromptResult>((resolve) => {
      this.pendingTurns.set(turnId, { resolve });
    });
  }

  onUpdate(sessionId: string, handler: (u: SessionUpdate) => void): void {
    this.updateHandlers.set(sessionId, handler);
  }

  onPermissionRequest(handler: (req: PermissionRequest) => Promise<PermissionDecision>): void {
    this.permissionHandler = handler;
  }

  /** No dynamic mode-switching exists in the app-server protocol (approval policy is fixed at thread/start). */
  async setMode(_sessionId: string, _modeId: string): Promise<void> {}

  async cancel(sessionId: string): Promise<void> {
    await this.client.request("turn/interrupt", { threadId: sessionId });
  }

  async stop(): Promise<void> {
    this.client.kill();
  }
}

interface ExecCommandApprovalParams {
  callId: string;
  command: string[];
  conversationId: string;
  cwd: string;
}
