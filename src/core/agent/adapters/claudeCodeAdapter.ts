import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { AcpClient } from "../acpClient.js";
import { maskSecrets } from "../../security/secretMasking.js";
import {
  InitializeResultSchema,
  NewSessionResultSchema,
  PromptResultSchema,
  SessionUpdateNotificationParamsSchema,
  type SessionUpdate,
} from "../acpSchemas.js";
import type {
  AgentAdapter,
  AgentCapabilities,
  PermissionDecision,
  PermissionRequest,
  PromptResult,
  SessionOptions,
} from "../agentAdapter.js";

export interface ClaudeCodeAdapterOptions {
  /** Directory that receives `<sessionId>.jsonl` transcripts of every session/update notification. */
  logsDir: string;
  /** Override the ACP bridge command. Defaults to `npx @zed-industries/claude-code-acp`. */
  command?: string;
  args?: string[];
}

export class ClaudeCodeAdapter implements AgentAdapter {
  private readonly client: AcpClient;
  private readonly updateHandlers = new Map<string, (u: SessionUpdate) => void>();
  private permissionHandler: ((req: PermissionRequest) => Promise<PermissionDecision>) | null = null;

  constructor(private readonly options: ClaudeCodeAdapterOptions) {
    this.client = new AcpClient({
      command: options.command ?? "npx",
      args: options.args ?? ["--yes", "@zed-industries/claude-code-acp"],
      inheritApiKey: false,
    });
    this.client.on("notification", (msg: { method: string; params?: unknown }) => {
      if (msg.method !== "session/update") return;
      const parsed = SessionUpdateNotificationParamsSchema.safeParse(msg.params);
      if (!parsed.success) return;
      this.logEvent(parsed.data.sessionId, msg);
      const handler = this.updateHandlers.get(parsed.data.sessionId);
      handler?.(parsed.data.update);
    });
    this.client.onServerRequest("session/request_permission", async (params) => {
      if (!this.permissionHandler) {
        return { outcome: "cancelled" };
      }
      const decision = await this.permissionHandler(params as PermissionRequest);
      return { outcome: decision };
    });
    this.client.start();
  }

  private logEvent(sessionId: string, msg: unknown): void {
    const path = join(this.options.logsDir, `${sessionId}.jsonl`);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, maskSecrets(JSON.stringify(msg)) + "\n");
  }

  async initialize(): Promise<AgentCapabilities> {
    const raw = await this.client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
    });
    const result = InitializeResultSchema.parse(raw);
    return {
      protocolVersion: result.protocolVersion,
      agentName: result.agentInfo?.name ?? "unknown",
      agentVersion: result.agentInfo?.version,
    };
  }

  async newSession(opts: SessionOptions): Promise<{ sessionId: string }> {
    const raw = await this.client.request("session/new", { cwd: opts.cwd, mcpServers: opts.mcpServers ?? [] });
    const result = NewSessionResultSchema.parse(raw);
    return { sessionId: result.sessionId };
  }

  async prompt(sessionId: string, message: string): Promise<PromptResult> {
    const raw = await this.client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text: message }],
    });
    return PromptResultSchema.parse(raw);
  }

  onUpdate(sessionId: string, handler: (u: SessionUpdate) => void): void {
    this.updateHandlers.set(sessionId, handler);
  }

  onPermissionRequest(handler: (req: PermissionRequest) => Promise<PermissionDecision>): void {
    this.permissionHandler = handler;
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.client.request("session/set_mode", { sessionId, modeId });
  }

  async cancel(sessionId: string): Promise<void> {
    await this.client.request("session/cancel", { sessionId });
  }

  async stop(): Promise<void> {
    this.client.kill();
  }
}
