import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Secretary, SecretaryPlanError } from "../src/core/secretary/secretary.js";
import type {
  AgentAdapter,
  AgentCapabilities,
  PermissionDecision,
  PermissionRequest,
  PromptResult,
  SessionOptions,
} from "../src/core/agent/agentAdapter.js";
import type { SessionUpdate } from "../src/core/agent/acpSchemas.js";

class FakeAdapter implements AgentAdapter {
  modeSet: string | null = null;
  permissionHandlerRegistered = false;
  stopped = false;
  private handler: ((u: SessionUpdate) => void) | null = null;
  private promptCount = 0;

  constructor(private readonly responses: string[]) {}

  async initialize(): Promise<AgentCapabilities> {
    return { protocolVersion: 1, agentName: "fake" };
  }

  async newSession(_opts: SessionOptions): Promise<{ sessionId: string }> {
    return { sessionId: "session-1" };
  }

  async prompt(_sessionId: string, _message: string): Promise<PromptResult> {
    const response = this.responses[this.promptCount] ?? "";
    this.promptCount++;
    this.handler?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: response } });
    return { stopReason: "end_turn" };
  }

  onUpdate(_sessionId: string, handler: (u: SessionUpdate) => void): void {
    this.handler = handler;
  }

  onPermissionRequest(_handler: (req: PermissionRequest) => Promise<PermissionDecision>): void {
    this.permissionHandlerRegistered = true;
  }

  async setMode(_sessionId: string, modeId: string): Promise<void> {
    this.modeSet = modeId;
  }

  async cancel(_sessionId: string): Promise<void> {}

  async stop(): Promise<void> {
    this.stopped = true;
  }
}

describe("Secretary", () => {
  let skillPath: string;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "keitra-secretary-"));
    skillPath = join(dir, "secretary.md");
    writeFileSync(
      skillPath,
      "---\nname: secretary\ndescription: test secretary\n---\nYou are the secretary.",
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not switch modes, but registers a permission handler as a safety net", async () => {
    const adapter = new FakeAdapter([
      JSON.stringify({ title: "Fix bug", description: "details", priority: "high", skills: ["ts-style"] }),
    ]);
    const secretary = new Secretary(adapter, skillPath);
    await secretary.plan("fix the login bug", { cwd: "/tmp" });
    expect(adapter.modeSet).toBeNull();
    expect(adapter.permissionHandlerRegistered).toBe(true);
  });

  it("parses a valid JSON plan on the first response", async () => {
    const adapter = new FakeAdapter([
      JSON.stringify({
        title: "Fix login bug",
        description: "SSO broken",
        priority: "high",
        skills: ["ts-style"],
        reasoning: "matches existing bug report",
      }),
    ]);
    const secretary = new Secretary(adapter, skillPath);
    const result = await secretary.plan("fix the login bug", { cwd: "/tmp" });
    expect(result.retried).toBe(false);
    expect(result.plan.title).toBe("Fix login bug");
    expect(result.plan.skills).toEqual(["ts-style"]);
    expect(adapter.stopped).toBe(true);
  });

  it("retries once when the first response is not valid JSON, then succeeds", async () => {
    const adapter = new FakeAdapter([
      "Sure! I'll get started on that right away.",
      JSON.stringify({ title: "Fix login bug", description: "SSO broken", priority: "normal", skills: [] }),
    ]);
    const secretary = new Secretary(adapter, skillPath);
    const result = await secretary.plan("fix the login bug", { cwd: "/tmp" });
    expect(result.retried).toBe(true);
    expect(result.plan.title).toBe("Fix login bug");
  });

  it("throws SecretaryPlanError after a failed retry, and still stops the adapter", async () => {
    const adapter = new FakeAdapter(["not json", "still not json"]);
    const secretary = new Secretary(adapter, skillPath);
    await expect(secretary.plan("fix the login bug", { cwd: "/tmp" })).rejects.toThrow(
      SecretaryPlanError,
    );
    expect(adapter.stopped).toBe(true);
  });

  it("applies default priority/skills when the plan omits them", async () => {
    const adapter = new FakeAdapter([JSON.stringify({ title: "Minimal plan" })]);
    const secretary = new Secretary(adapter, skillPath);
    const result = await secretary.plan("do something minimal", { cwd: "/tmp" });
    expect(result.plan.priority).toBe("normal");
    expect(result.plan.skills).toEqual([]);
  });
});
