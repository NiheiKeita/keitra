import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { SecretaryToolError, type SecretaryTool } from "./secretaryTools.js";

/**
 * A small MCP server over stdio (newline-delimited JSON-RPC 2.0), enough for
 * an agent to list and call Keitra's secretary tools. Hand-rolled so Keitra
 * needs no extra dependency.
 */
const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_LINE_BYTES = 1_000_000;

type JsonRpcId = string | number | null;
interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface McpServerInfo {
  name: string;
  version: string;
}

export class McpToolServer {
  private readonly byName: Map<string, SecretaryTool>;

  constructor(
    private readonly tools: SecretaryTool[],
    private readonly info: McpServerInfo = { name: "keitra", version: "0.0.0" },
  ) {
    this.byName = new Map(tools.map((tool) => [tool.name, tool]));
  }

  /** Handles one JSON-RPC message; returns the response, or null for notifications. */
  async handle(message: unknown): Promise<Record<string, unknown> | null> {
    if (!isRequest(message)) {
      return errorResponse(null, -32600, "invalid request");
    }
    const { id, method, params } = message;
    const isNotification = id === undefined;
    try {
      const result = await this.dispatch(method, params ?? {});
      if (isNotification) return null;
      return { jsonrpc: "2.0", id, result };
    } catch (err) {
      if (isNotification) return null;
      if (err instanceof RpcError) return errorResponse(id ?? null, err.code, err.message);
      return errorResponse(id ?? null, -32603, err instanceof Error ? err.message : String(err));
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return {
          protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.info,
        };
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return {};
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: this.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        };
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const tool = this.byName.get(name);
        if (!tool) throw new RpcError(-32602, `unknown tool: ${name}`);
        try {
          const text = await tool.call(params.arguments ?? {});
          return { content: [{ type: "text", text }], isError: false };
        } catch (err) {
          // Tool failures go back to the model as a result it can read, not a protocol error.
          const text = err instanceof SecretaryToolError || err instanceof Error ? err.message : String(err);
          return { content: [{ type: "text", text }], isError: true };
        }
      }
      default:
        throw new RpcError(-32601, `method not found: ${method}`);
    }
  }

  /** Serves until the input closes. */
  serve(input: Readable, output: Writable): Promise<void> {
    const lines = createInterface({ input, crlfDelay: Infinity });
    const write = (response: Record<string, unknown> | null) => {
      if (response) output.write(`${JSON.stringify(response)}\n`);
    };
    let chain = Promise.resolve();
    lines.on("line", (line) => {
      if (!line.trim()) return;
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
        write(errorResponse(null, -32600, "message too large"));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        write(errorResponse(null, -32700, "parse error"));
        return;
      }
      // One at a time, so tool calls that change state never interleave.
      chain = chain.then(async () => write(await this.handle(parsed)));
    });
    return new Promise((resolve) => lines.on("close", () => void chain.then(resolve)));
  }
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function isRequest(message: unknown): message is JsonRpcRequest {
  if (!message || typeof message !== "object") return false;
  const m = message as Record<string, unknown>;
  return m.jsonrpc === "2.0" && typeof m.method === "string" && (m.params === undefined || typeof m.params === "object");
}

function errorResponse(id: JsonRpcId, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
