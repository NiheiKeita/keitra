import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { EventEmitter } from "node:events";

// Environment variables that must NOT be inherited by the ACP bridge child
// process. `claude-code-acp` refuses to start if it detects it is running
// inside another Claude Code session (CLAUDECODE=1), which is always true
// when Keitra itself runs as a Claude Code agent. See
// docs/acp-observed-schema.md for the observed error.
export const CLAUDE_CODE_ENV_VARS_TO_STRIP = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
] as const;

export interface AcpClientOptions {
  command: string;
  args?: string[];
  cwd?: string;
  /** Inherit ANTHROPIC_API_KEY into the child process. Default: false (keep subscription billing). */
  inheritApiKey?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export type IncomingMessage = JsonRpcResponse | JsonRpcNotification | (JsonRpcRequest & { id: number });

function isResponse(msg: IncomingMessage): msg is JsonRpcResponse {
  return "id" in msg && !("method" in msg);
}

function isServerRequest(msg: IncomingMessage): msg is JsonRpcRequest & { id: number } {
  return "id" in msg && "method" in msg && msg.id !== undefined;
}

function isNotification(msg: IncomingMessage): msg is JsonRpcNotification {
  return "method" in msg && !("id" in msg);
}

/**
 * Minimal JSON-RPC 2.0 over stdio client for talking to an ACP bridge process
 * (e.g. `@zed-industries/claude-code-acp`, `codex-acp`).
 */
export class AcpClient extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: Interface | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private serverRequestHandlers = new Map<string, (params: unknown) => Promise<unknown>>();
  private exited = false;

  constructor(private readonly options: AcpClientOptions) {
    super();
  }

  start(): void {
    if (this.child) {
      throw new Error("AcpClient already started");
    }
    const env: NodeJS.ProcessEnv = { ...(this.options.env ?? process.env) };
    for (const key of CLAUDE_CODE_ENV_VARS_TO_STRIP) {
      delete env[key];
    }
    if (!this.options.inheritApiKey) {
      delete env.ANTHROPIC_API_KEY;
    }

    this.child = spawn(this.options.command, this.options.args ?? [], {
      cwd: this.options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.rl = createInterface({ input: this.child.stdout });
    this.rl.on("line", (line) => this.handleLine(line));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.emit("stderr", chunk.toString("utf-8"));
    });
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error(`ACP process exited before response (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
      this.emit("exit", { code, signal });
    });
    this.child.on("error", (err) => {
      this.emit("processError", err);
    });
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let msg: IncomingMessage;
    try {
      msg = JSON.parse(line) as IncomingMessage;
    } catch {
      this.emit("unparsedLine", line);
      return;
    }

    if (isResponse(msg)) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        waiter.reject(new Error(`${msg.error.message} (code ${msg.error.code})`));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    if (isServerRequest(msg)) {
      const handler = this.serverRequestHandlers.get(msg.method);
      if (!handler) {
        this.emit("unhandledServerRequest", msg);
        return;
      }
      void handler(msg.params).then(
        (result) => this.writeMessage({ jsonrpc: "2.0", id: msg.id, result }),
        (err: Error) =>
          this.writeMessage({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: err.message },
          }),
      );
      return;
    }

    if (isNotification(msg)) {
      this.emit("notification", msg);
      return;
    }
  }

  private writeMessage(msg: object): void {
    if (!this.child || this.exited) {
      throw new Error("Cannot write to a stopped ACP process");
    }
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (!this.child || this.exited) {
      return Promise.reject(new Error("ACP process is not running"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.writeMessage({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Register a handler for requests the ACP server sends to us (e.g. session/request_permission). */
  onServerRequest(method: string, handler: (params: unknown) => Promise<unknown>): void {
    this.serverRequestHandlers.set(method, handler);
  }

  kill(): void {
    this.child?.kill();
  }
}
