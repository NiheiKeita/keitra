import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.fn();

vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stdin: PassThrough;
    stderr: PassThrough;
    kill: () => void;
  };
  child.stdout = new PassThrough();
  child.stdin = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

describe("CodexAdapter", () => {
  let child: ReturnType<typeof createFakeChild>;
  let written: string[];

  beforeEach(() => {
    spawnMock.mockReset();
    child = createFakeChild();
    spawnMock.mockReturnValue(child);
    written = [];
    child.stdin.on("data", (chunk: Buffer) => written.push(chunk.toString("utf-8")));
  });

  function lastSent(): { id: number; method: string; params?: unknown } {
    return JSON.parse(written[written.length - 1]!);
  }

  it("spawns `codex app-server --stdio`", async () => {
    const { CodexAdapter } = await import("../src/core/agent/adapters/codexAdapter.js");
    new CodexAdapter();
    expect(spawnMock).toHaveBeenCalledWith("codex", ["app-server", "--stdio"], expect.anything());
  });

  it("initialize() sends clientInfo (Codex requires it, unlike ACP's protocolVersion)", async () => {
    const { CodexAdapter } = await import("../src/core/agent/adapters/codexAdapter.js");
    const adapter = new CodexAdapter();
    const promise = adapter.initialize();
    await new Promise((r) => setImmediate(r));
    const sent = lastSent();
    expect(sent.method).toBe("initialize");
    expect(sent.params).toEqual({ clientInfo: { name: "keitra", version: "0.1.0" } });
    child.stdout.write(JSON.stringify({ id: sent.id, result: {} }) + "\n");
    await expect(promise).resolves.toEqual({ protocolVersion: 1, agentName: "codex" });
  });

  it("newSession() maps thread/start's thread.id to sessionId", async () => {
    const { CodexAdapter } = await import("../src/core/agent/adapters/codexAdapter.js");
    const adapter = new CodexAdapter();
    const promise = adapter.newSession({ cwd: "/tmp" });
    await new Promise((r) => setImmediate(r));
    const sent = lastSent();
    expect(sent.method).toBe("thread/start");
    child.stdout.write(JSON.stringify({ id: sent.id, result: { thread: { id: "thread-1" } } }) + "\n");
    await expect(promise).resolves.toEqual({ sessionId: "thread-1" });
  });

  it("prompt() resolves only on the turn/completed notification, not turn/start's immediate response", async () => {
    const { CodexAdapter } = await import("../src/core/agent/adapters/codexAdapter.js");
    const adapter = new CodexAdapter();

    const promise = adapter.prompt("thread-1", "hello");
    await new Promise((r) => setImmediate(r));
    const sent = lastSent();
    expect(sent.method).toBe("turn/start");
    expect(sent.params).toEqual({ threadId: "thread-1", input: [{ type: "text", text: "hello" }] });

    // turn/start's own response is just an ack — must NOT resolve prompt().
    child.stdout.write(
      JSON.stringify({ id: sent.id, result: { turn: { id: "turn-1", status: "inProgress" } } }) + "\n",
    );
    await new Promise((r) => setImmediate(r));

    let settled = false;
    void promise.then(() => (settled = true));
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);

    child.stdout.write(
      JSON.stringify({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
      }) + "\n",
    );
    await expect(promise).resolves.toEqual({ stopReason: "end_turn" });
  });

  it("maps a non-completed turn status to a distinct stopReason (never silently 'end_turn')", async () => {
    const { CodexAdapter } = await import("../src/core/agent/adapters/codexAdapter.js");
    const adapter = new CodexAdapter();
    const promise = adapter.prompt("thread-1", "hello");
    await new Promise((r) => setImmediate(r));
    const sent = lastSent();
    child.stdout.write(
      JSON.stringify({ id: sent.id, result: { turn: { id: "turn-1", status: "inProgress" } } }) + "\n",
    );
    await new Promise((r) => setImmediate(r));
    child.stdout.write(
      JSON.stringify({
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-1", status: "interrupted" } },
      }) + "\n",
    );
    await expect(promise).resolves.toEqual({ stopReason: "interrupted" });
  });

  it("streams item/agentMessage/delta notifications as agent_message_chunk updates", async () => {
    const { CodexAdapter } = await import("../src/core/agent/adapters/codexAdapter.js");
    const adapter = new CodexAdapter();
    const updates: unknown[] = [];
    adapter.onUpdate("thread-1", (u) => updates.push(u));

    child.stdout.write(
      JSON.stringify({
        method: "item/agentMessage/delta",
        params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", delta: "hi" },
      }) + "\n",
    );
    await new Promise((r) => setImmediate(r));

    expect(updates).toEqual([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
    ]);
  });

  it("translates an execCommandApproval server request using the registered permission handler", async () => {
    const { CodexAdapter } = await import("../src/core/agent/adapters/codexAdapter.js");
    const adapter = new CodexAdapter();
    adapter.onPermissionRequest(async (req) => {
      expect(req.toolCall?.rawInput?.command).toBe("rm -rf .");
      return { outcome: "selected", optionId: "allow" };
    });

    child.stdout.write(
      JSON.stringify({
        id: 99,
        method: "execCommandApproval",
        params: { callId: "call-1", command: ["rm", "-rf", "."], conversationId: "thread-1", cwd: "/tmp" },
      }) + "\n",
    );
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const reply = JSON.parse(written[written.length - 1]!);
    expect(reply).toEqual({ jsonrpc: "2.0", id: 99, result: { decision: "approved" } });
  });

  it("denies an execCommandApproval when the handler rejects", async () => {
    const { CodexAdapter } = await import("../src/core/agent/adapters/codexAdapter.js");
    const adapter = new CodexAdapter();
    adapter.onPermissionRequest(async () => ({ outcome: "selected", optionId: "reject" }));

    child.stdout.write(
      JSON.stringify({
        id: 100,
        method: "execCommandApproval",
        params: { callId: "call-2", command: ["curl", "evil.example"], conversationId: "thread-1", cwd: "/tmp" },
      }) + "\n",
    );
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const reply = JSON.parse(written[written.length - 1]!);
    expect(reply.result.decision).toEqual({ denied: { rejection: "rejected by Keitra approval policy" } });
  });
});
