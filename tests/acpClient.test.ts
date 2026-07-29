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

describe("AcpClient", () => {
  let child: ReturnType<typeof createFakeChild>;

  beforeEach(async () => {
    spawnMock.mockReset();
    child = createFakeChild();
    spawnMock.mockReturnValue(child);
  });

  it("strips Claude Code nested-session env vars and ANTHROPIC_API_KEY by default", async () => {
    const { AcpClient } = await import("../src/core/agent/acpClient.js");
    const client = new AcpClient({
      command: "fake-bridge",
      env: { CLAUDECODE: "1", ANTHROPIC_API_KEY: "sk-secret", KEEP_ME: "yes" },
    });
    client.start();
    const [, , spawnOpts] = spawnMock.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }];
    expect(spawnOpts.env.CLAUDECODE).toBeUndefined();
    expect(spawnOpts.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(spawnOpts.env.KEEP_ME).toBe("yes");
  });

  it("matches responses to requests by id", async () => {
    const { AcpClient } = await import("../src/core/agent/acpClient.js");
    const client = new AcpClient({ command: "fake-bridge" });
    client.start();

    const written: string[] = [];
    child.stdin.on("data", (chunk: Buffer) => written.push(chunk.toString("utf-8")));

    const promise = client.request("initialize", { protocolVersion: 1 });
    await new Promise((r) => setImmediate(r));

    const sentMsg = JSON.parse(written[0]!);
    expect(sentMsg.method).toBe("initialize");
    child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: sentMsg.id, result: { ok: true } }) + "\n");

    await expect(promise).resolves.toEqual({ ok: true });
  });

  it("rejects pending requests when the process exits early", async () => {
    const { AcpClient } = await import("../src/core/agent/acpClient.js");
    const client = new AcpClient({ command: "fake-bridge" });
    client.start();

    const promise = client.request("initialize", {});
    child.emit("exit", 1, null);

    await expect(promise).rejects.toThrow(/exited before response/);
  });

  it("emits notifications separately from responses", async () => {
    const { AcpClient } = await import("../src/core/agent/acpClient.js");
    const client = new AcpClient({ command: "fake-bridge" });
    client.start();

    const received: unknown[] = [];
    client.on("notification", (msg) => received.push(msg));

    child.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1" } }) + "\n",
    );
    await new Promise((r) => setImmediate(r));

    expect(received).toHaveLength(1);
  });

  it("responds to server-initiated requests via registered handlers", async () => {
    const { AcpClient } = await import("../src/core/agent/acpClient.js");
    const client = new AcpClient({ command: "fake-bridge" });
    client.start();
    client.onServerRequest("session/request_permission", async () => ({ outcome: "selected", optionId: "allow" }));

    const written: string[] = [];
    child.stdin.on("data", (chunk: Buffer) => written.push(chunk.toString("utf-8")));

    child.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: 42, method: "session/request_permission", params: {} }) + "\n",
    );
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const reply = JSON.parse(written[0]!);
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: 42,
      result: { outcome: "selected", optionId: "allow" },
    });
  });
});
