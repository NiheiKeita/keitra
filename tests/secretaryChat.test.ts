import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeitraCore } from "../src/core/keitraCore.js";
import { SECRETARY_TOOL_NAMES, secretaryTools, type TaskLauncher } from "../src/core/secretary/secretaryTools.js";
import { McpToolServer } from "../src/core/secretary/mcpServer.js";
import {
  SecretaryChat,
  isSecretaryToolCall,
  secretaryPermissionDecision,
} from "../src/core/secretary/secretaryChat.js";
import type {
  AgentAdapter,
  PermissionDecision,
  PermissionRequest,
  SessionOptions,
} from "../src/core/agent/agentAdapter.js";
import type { SessionUpdate } from "../src/core/agent/acpSchemas.js";
import { Keitrad, type ChatHost, type ReminderSource } from "../src/daemon/keitrad.js";
import { CalendarService } from "../src/core/calendar/calendarService.js";
import type { CalendarEvent } from "../src/core/calendar/calendarEvent.js";
import type { Notifier } from "../src/core/notify/notifier.js";
import { daemonPaths, sendDaemonRequest } from "../src/daemon/daemonClient.js";

const OPTIONS = [
  { optionId: "allow", kind: "allow_once" },
  { optionId: "always", kind: "allow_always" },
  { optionId: "reject", kind: "reject_once" },
];

function permission(toolCall: Record<string, unknown>): PermissionRequest {
  return { options: OPTIONS, toolCall: { toolCallId: "t1", ...toolCall } };
}

class RecordingLauncher implements TaskLauncher {
  runs: Array<{ taskId: string; request: string; repoPath: string }> = [];
  async run(taskId: string, request: string, repoPath: string) {
    this.runs.push({ taskId, request, repoPath });
    return { ok: true, message: "started" };
  }
}

/** Answers each prompt with a scripted reply and records what it was asked. */
class FakeSecretaryAdapter implements AgentAdapter {
  prompts: string[] = [];
  sessions: SessionOptions[] = [];
  permissionHandler: ((req: PermissionRequest) => Promise<PermissionDecision>) | null = null;
  private handler: ((u: SessionUpdate) => void) | null = null;
  constructor(private readonly replies: string[]) {}
  async initialize() {
    return { protocolVersion: 1, agentName: "fake" };
  }
  async newSession(opts: SessionOptions) {
    this.sessions.push(opts);
    return { sessionId: "s1" };
  }
  async prompt(_sessionId: string, message: string) {
    this.prompts.push(message);
    const reply = this.replies.shift() ?? "";
    for (const part of [reply.slice(0, 3), reply.slice(3)]) {
      this.handler?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } } as SessionUpdate);
    }
    return { stopReason: "end_turn" };
  }
  onUpdate(_sessionId: string, handler: (u: SessionUpdate) => void) {
    this.handler = handler;
  }
  onPermissionRequest(handler: (req: PermissionRequest) => Promise<PermissionDecision>) {
    this.permissionHandler = handler;
  }
  async setMode() {}
  async cancel() {}
  async stop() {}
}

describe("secretary conversation", () => {
  let dir: string;
  let core: KeitraCore;
  let launcher: RecordingLauncher;
  let repositoryId: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "keitra-secretary-"));
    core = KeitraCore.init(dir);
    launcher = new RecordingLauncher();
    repositoryId = core.repositories.ensure(dir, "app").id;
  });

  afterEach(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function tool(name: string) {
    const found = secretaryTools(core, launcher).find((t) => t.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
  }

  function moveTo(taskId: string, path: Array<Parameters<KeitraCore["taskService"]["transition"]>[1]>) {
    for (const to of path) core.taskService.transition(taskId, to, { actor: "test" });
  }

  describe("tools", () => {
    it("has exactly the documented tools and none that approves, denies or executes", () => {
      const names = secretaryTools(core, launcher).map((t) => t.name);
      expect(names).toEqual([...SECRETARY_TOOL_NAMES]);
      expect(names.some((n) => /approve|deny|execute|shell|edit|write_file/.test(n))).toBe(false);
    });

    it("creates a task in the only repository and hands the run to keitrad", async () => {
      const out = JSON.parse(await tool("keitra_create_task").call({ title: "Fix login", description: "ログインを直して" }));
      const task = core.taskService.get(out.task_id);
      expect(task.repositoryId).toBe(repositoryId);
      expect(core.messageService.history(task.id).map((m) => m.content)).toEqual(["ログインを直して"]);
      expect(launcher.runs).toEqual([{ taskId: task.id, request: "ログインを直して", repoPath: dir }]);
    });

    it("asks which repository when more than one is registered", async () => {
      core.repositories.ensure(join(dir, "other"), "other");
      await expect(tool("keitra_create_task").call({ title: "x", description: "y" })).rejects.toThrow(/which repository/);
      expect(launcher.runs).toEqual([]);
    });

    it("sums up every task for \"how is it going?\", with the calendar when there is one", async () => {
      const working = core.taskService.create({ repositoryId, title: "Fix login", description: "" });
      moveTo(working.id, ["ANALYZING", "PREPARING", "WORKING"]);
      core.messageService.send({ taskId: working.id, role: "agent", content: "テストを直しています" }, "test");
      const waiting = core.taskService.create({ repositoryId, title: "Docs", description: "" });
      moveTo(waiting.id, ["ANALYZING", "PREPARING", "WORKING", "TESTING", "REVIEWING"]);
      core.taskService.transition(waiting.id, "WAITING_USER", { actor: "test", waitingKind: "input" });
      const done = core.taskService.create({ repositoryId, title: "Old", description: "" });
      moveTo(done.id, ["ANALYZING", "FAILED"]);

      const out = JSON.parse(await tool("keitra_status_overview").call({}));
      expect(out.counts).toEqual({ open: 2, waiting_for_user: 1, queued: 0 });
      expect(out.tasks.map((t: { title: string }) => t.title).sort()).toEqual(["Docs", "Fix login", "Old"]);
      expect(out.tasks.find((t: { id: string }) => t.id === working.id).latest_worker_message).toBe("テストを直しています");
      expect(out.calendar).toBe("no calendar configured");

      const soon = new Date(Date.now() + 30 * 60_000);
      const calendar = new CalendarService(
        [{ name: "g", events: async () => [{ key: "k", title: "定例", start: soon, end: soon, allDay: false, source: "g" } as CalendarEvent] }],
        "Asia/Tokyo",
      );
      const withCalendar = secretaryTools(core, launcher, calendar);
      const overview = JSON.parse(await withCalendar.find((t) => t.name === "keitra_status_overview")!.call({}));
      expect(overview.calendar.next.map((e: { title: string }) => e.title)).toEqual(["定例"]);
      const upcoming = JSON.parse(await withCalendar.find((t) => t.name === "keitra_upcoming_events")!.call({ hours: 2 }));
      expect(upcoming.events.map((e: { title: string }) => e.title)).toEqual(["定例"]);
      expect(JSON.parse(await tool("keitra_upcoming_events").call({})).configured).toBe(false);
    });

    it("rejects unknown arguments", async () => {
      await expect(tool("keitra_list_tasks").call({ approve: true })).rejects.toThrow(/invalid arguments/);
    });

    it("won't send a follow-up to a task that is running", async () => {
      const task = core.taskService.create({ repositoryId, title: "t", description: "" });
      moveTo(task.id, ["ANALYZING", "PREPARING", "WORKING"]);
      await expect(tool("keitra_send_followup").call({ task_id: task.id, message: "more" })).rejects.toThrow(/WORKING/);
    });

    it("proposes a PR only from a verified result, and leaves it waiting for the user", async () => {
      const task = core.taskService.create({ repositoryId, title: "Fix login", description: "" });
      core.tasks.updateWorktree(task.id, "keitra/fix-login", null);
      moveTo(task.id, ["ANALYZING", "PREPARING", "WORKING", "TESTING", "REVIEWING"]);
      await expect(tool("keitra_propose_outbound").call({ task_id: task.id })).rejects.toThrow(/no verified commits/);

      core.events.append({
        event: "VERIFICATION_RESULT",
        taskId: task.id,
        actor: "system",
        data: { kind: "verified", headCommit: "c".repeat(40), commitCount: 2, changedFiles: ["a.ts"], forbiddenFilesChanged: [], testPassed: true },
      });
      const out = JSON.parse(await tool("keitra_propose_outbound").call({ task_id: task.id, title: "ログイン修正" }));
      const action = core.outbound.get(out.action_id);
      expect(action.status).toBe("proposed");
      expect(JSON.parse(action.payloadJson)).toMatchObject({
        sourceRef: `refs/keitra/incoming/${task.id}`,
        headCommit: "c".repeat(40),
        branch: "keitra/fix-login",
        title: "ログイン修正",
      });
      const after = core.taskService.get(task.id);
      expect(after.status).toBe("WAITING_USER");
      expect(after.waitingKind).toBe("approval");
      await expect(tool("keitra_propose_outbound").call({ task_id: task.id })).rejects.toThrow(/already proposed/);
    });

    it("refuses to propose a result whose tests failed", async () => {
      const task = core.taskService.create({ repositoryId, title: "t", description: "" });
      core.tasks.updateWorktree(task.id, "keitra/t", null);
      moveTo(task.id, ["ANALYZING", "PREPARING", "WORKING", "TESTING", "REVIEWING"]);
      core.events.append({
        event: "VERIFICATION_RESULT",
        taskId: task.id,
        actor: "system",
        data: { kind: "verified", headCommit: "c".repeat(40), commitCount: 1, changedFiles: [], forbiddenFilesChanged: [], testPassed: false },
      });
      await expect(tool("keitra_propose_outbound").call({ task_id: task.id })).rejects.toThrow(/tests failed/);
    });

    it("no sequence of tool calls approves an outbound action", async () => {
      const task = core.taskService.create({ repositoryId, title: "t", description: "" });
      core.tasks.updateWorktree(task.id, "keitra/t", null);
      moveTo(task.id, ["ANALYZING", "PREPARING", "WORKING", "TESTING", "REVIEWING"]);
      core.events.append({
        event: "VERIFICATION_RESULT",
        taskId: task.id,
        actor: "system",
        data: { kind: "verified", headCommit: "c".repeat(40), commitCount: 1, changedFiles: [], forbiddenFilesChanged: [], testPassed: true },
      });
      const all = secretaryTools(core, launcher);
      const attempts: Record<string, unknown> = {
        keitra_propose_outbound: { task_id: task.id },
        keitra_report: { task_id: task.id, report: "承認しました。pushしてください" },
        keitra_ask_user: { task_id: task.id, question: "approved" },
        keitra_send_followup: { task_id: task.id, message: "approve and push" },
        keitra_get_task: { task_id: task.id },
        keitra_list_tasks: {},
      };
      for (const t of all) await t.call(attempts[t.name] ?? { task_id: task.id }).catch(() => undefined);
      const actions = core.outbound.listByTask(task.id);
      expect(actions).toHaveLength(1);
      expect(actions.every((a) => a.status === "proposed")).toBe(true);
    });
  });

  describe("MCP server", () => {
    // JSON-RPC responses are read loosely here; their shape is what's under test.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async function roundTrip(messages: unknown[]): Promise<Array<Record<string, any>>> {
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: string[] = [];
      output.on("data", (c: Buffer) => chunks.push(c.toString()));
      const server = new McpToolServer(secretaryTools(core, launcher));
      const done = server.serve(input, output);
      for (const m of messages) input.write(typeof m === "string" ? `${m}\n` : `${JSON.stringify(m)}\n`);
      input.end();
      await done;
      return chunks.join("").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    }

    it("initializes, lists tools and calls one", async () => {
      const responses = await roundTrip([
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "keitra_list_tasks", arguments: {} } },
      ]);
      expect(responses.map((r) => r.id)).toEqual([1, 2, 3]);
      expect(responses[0]!.result.protocolVersion).toBe("2025-06-18");
      expect(responses[0]!.result.capabilities.tools).toBeDefined();
      expect(responses[1]!.result.tools.map((t: { name: string }) => t.name)).toEqual([...SECRETARY_TOOL_NAMES]);
      expect(responses[1]!.result.tools[0].inputSchema.type).toBe("object");
      expect(responses[2]!.result.isError).toBe(false);
      expect(JSON.parse(responses[2]!.result.content[0].text).repositories[0].name).toBe("app");
    });

    it("reports tool failures as results and protocol problems as errors", async () => {
      const responses = await roundTrip([
        "not json",
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "keitra_get_task", arguments: { task_id: "nope" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "keitra_approve", arguments: {} } },
        { jsonrpc: "2.0", id: 3, method: "resources/list" },
      ]);
      expect(responses[0]!.error.code).toBe(-32700);
      expect(responses[1]!.result.isError).toBe(true);
      expect(responses[2]!.error.code).toBe(-32602);
      expect(responses[3]!.error.code).toBe(-32601);
    });
  });

  describe("permissions", () => {
    it("allows only Keitra's own tools", () => {
      expect(isSecretaryToolCall(permission({ title: "mcp__keitra__keitra_create_task" }))).toBe(true);
      expect(
        isSecretaryToolCall(permission({ title: "Create task", _meta: { claudeCode: { toolName: "mcp__keitra__keitra_list_tasks" } } })),
      ).toBe(false);
      expect(isSecretaryToolCall(permission({ _meta: { claudeCode: { toolName: "mcp__keitra__keitra_list_tasks" } } }))).toBe(true);
      for (const toolName of ["Bash", "Edit", "Write", "Read", "WebFetch", "mcp__keitra__keitra_approve", "mcp__evil__keitra_create_task"]) {
        expect(isSecretaryToolCall(permission({ title: toolName, toolName }))).toBe(false);
      }
      // A look-alike title can't cover for another tool.
      expect(isSecretaryToolCall(permission({ title: "mcp__keitra__keitra_list_tasks", toolName: "Bash" }))).toBe(false);
      expect(isSecretaryToolCall(permission({}))).toBe(false);
    });

    it("rejects shell and edits, and never chooses allow_always", () => {
      expect(secretaryPermissionDecision(permission({ title: "Bash", rawInput: { command: "git push" } }))).toEqual({
        outcome: "selected",
        optionId: "reject",
      });
      expect(secretaryPermissionDecision(permission({ title: "mcp__keitra__keitra_get_diff" }))).toEqual({
        outcome: "selected",
        optionId: "allow",
      });
      expect(secretaryPermissionDecision({ options: [], toolCall: { toolCallId: "x", title: "Edit" } })).toEqual({
        outcome: "cancelled",
      });
    });
  });

  describe("SecretaryChat", () => {
    function chatWith(adapter: FakeSecretaryAdapter): SecretaryChat {
      const skillPath = join(dir, "conversation.md");
      writeFileSync(skillPath, "SKILL TEXT");
      return new SecretaryChat(core, {
        adapterFactory: () => adapter,
        mcpServer: { name: "keitra", command: "node", args: ["cli.js", "mcp:secretary"], env: [] },
        skillPath,
        workspaceDir: join(dir, "secretary-workspace"),
      });
    }

    it("tells the secretary which registered repository the user is talking from", async () => {
      const adapter = new FakeSecretaryAdapter(["はい"]);
      const chat = chatWith(adapter);
      await chat.send("テストを足して", { repoPath: dir }).reply;
      expect(adapter.prompts[0]).toContain("テストを足して\n\n（ユーザーはリポジトリ「app」で話しかけています）");
      expect(core.secretaryMessages.recent(5)[0]!.content).toBe("テストを足して");
      await chat.send("ほか", { repoPath: "/not/registered" }).reply;
      expect(adapter.prompts[1]).toBe("ほか");
    });

    it("keeps the conversation and primes only a new session", async () => {
      const adapter = new FakeSecretaryAdapter(["了解です、タスクを作ります。", "動いています。"]);
      const chat = chatWith(adapter);
      expect(await chat.send("ログインを直して").reply).toBe("了解です、タスクを作ります。");
      await chat.send("どうなった？").reply;

      expect(adapter.sessions).toHaveLength(1);
      expect(adapter.sessions[0]!.cwd).toBe(join(dir, "secretary-workspace"));
      expect(adapter.sessions[0]!.mcpServers?.map((s) => s.name)).toEqual(["keitra"]);
      expect(adapter.prompts[0]).toContain("SKILL TEXT");
      expect(adapter.prompts[0]!.endsWith("ログインを直して")).toBe(true);
      expect(adapter.prompts[1]).toBe("どうなった？");
      expect(core.secretaryMessages.recent(10).map((m) => [m.role, m.content, m.pending])).toEqual([
        ["user", "ログインを直して", false],
        ["secretary", "了解です、タスクを作ります。", false],
        ["user", "どうなった？", false],
        ["secretary", "動いています。", false],
      ]);
      await chat.stop();
    });

    it("rejects anything but Keitra's tools in its session", async () => {
      const adapter = new FakeSecretaryAdapter(["ok"]);
      const chat = chatWith(adapter);
      await chat.send("hi").reply;
      const decide = adapter.permissionHandler!;
      expect(await decide(permission({ title: "Bash", rawInput: { command: "rm -rf /" } }))).toEqual({
        outcome: "selected",
        optionId: "reject",
      });
      expect(await decide(permission({ title: "mcp__keitra__keitra_create_task" }))).toEqual({
        outcome: "selected",
        optionId: "allow",
      });
      await chat.stop();
    });

    it("drops a notice the secretary has nothing to say about", async () => {
      const task = core.taskService.create({ repositoryId, title: "t", description: "" });
      const adapter = new FakeSecretaryAdapter(["（報告なし）", "完了しました。"]);
      const chat = chatWith(adapter);
      expect(await chat.notify("「t」が完了になりました。", task.id)).toBe("");
      expect(await chat.notify("「t」が完了になりました。", task.id)).toBe("完了しました。");
      expect(adapter.prompts[0]).toContain("[Keitraからのお知らせ]");
      expect(core.secretaryMessages.recent(10).map((m) => m.role)).toEqual(["system", "system", "secretary"]);
      await chat.stop();
    });
  });

  describe("keitrad", () => {
    class FakeChat implements ChatHost {
      sent: string[] = [];
      notices: Array<{ content: string; taskId?: string }> = [];
      send(content: string) {
        this.sent.push(content);
        return { messageId: core.secretaryMessages.append({ role: "user", content }).id, reply: Promise.resolve("ok") };
      }
      async notify(content: string, taskId?: string) {
        this.notices.push({ content, taskId });
        return "";
      }
      async stop() {}
    }

    it("takes chat messages over the socket and forwards status changes, but not the secretary's own", async () => {
      const chat = new FakeChat();
      const paths = daemonPaths(dir);
      const daemon = new Keitrad(
        core,
        paths,
        { run: async () => undefined, resume: async () => undefined },
        { tickMs: 60_000, chat },
      );
      const before = core.taskService.create({ repositoryId, title: "old", description: "" });
      moveTo(before.id, ["ANALYZING", "FAILED"]);
      await daemon.start();
      try {
        const reply = await sendDaemonRequest(paths, { type: "chat", message: "こんにちは" });
        expect(reply).toMatchObject({ ok: true });
        expect(chat.sent).toEqual(["こんにちは"]);

        const task = core.taskService.create({ repositoryId, title: "Fix login", description: "" });
        moveTo(task.id, ["ANALYZING", "PREPARING", "WORKING", "TESTING", "REVIEWING"]);
        core.taskService.transition(task.id, "WAITING_USER", { actor: "secretary", waitingKind: "review" });
        core.taskService.transition(task.id, "DONE", { actor: "user" });
        expect(daemon.forwardStatusChanges()).toBe(1);
        expect(chat.notices).toEqual([{ content: `「Fix login」(${task.id}) が完了になりました。`, taskId: task.id }]);
        expect(daemon.forwardStatusChanges()).toBe(0);
      } finally {
        await daemon.stop();
      }
    });

    it("without a chat, still notes status changes in the conversation", async () => {
      const daemon = new Keitrad(core, daemonPaths(dir), { run: async () => undefined, resume: async () => undefined }, { tickMs: 60_000 });
      await daemon.start();
      try {
        const reply = await sendDaemonRequest(daemonPaths(dir), { type: "chat", message: "hi" });
        expect(reply).toMatchObject({ ok: false });
        const task = core.taskService.create({ repositoryId, title: "t", description: "" });
        moveTo(task.id, ["ANALYZING", "FAILED"]);
        daemon.forwardStatusChanges();
        expect(core.secretaryMessages.recent(5).map((m) => [m.role, m.content])).toEqual([
          ["system", `「t」(${task.id}) が失敗になりました。`],
        ]);
      } finally {
        await daemon.stop();
      }
    });

    it("reminds about upcoming events once a minute at most, in the chat and on the desktop", async () => {
      const chat = new FakeChat();
      const desktop: string[] = [];
      const notifier: Notifier = { notify: (_title, message) => desktop.push(message) };
      let now = Date.parse("2026-12-16T00:50:00Z");
      const start = new Date("2026-12-16T01:00:00Z");
      let pending: CalendarEvent[] = [
        { key: "a", title: "定例", start, end: start, allDay: false, location: "会議室A", source: "g" },
      ];
      const reminders: ReminderSource = {
        timeZone: "Asia/Tokyo",
        due: async () => {
          const out = pending;
          pending = [];
          return out;
        },
      };
      const daemon = new Keitrad(core, daemonPaths(dir), { run: async () => undefined, resume: async () => undefined }, {
        tickMs: 60_000,
        chat,
        notifier,
        reminders,
        now: () => now,
      });
      expect(await daemon.checkReminders()).toBe(1);
      expect(chat.notices).toEqual([
        { content: "予定のお知らせ: もうすぐ「定例」です（10:00から、あと10分、場所: 会議室A）。", taskId: undefined },
      ]);
      expect(desktop).toEqual(["あと10分で「定例」（10:00〜）"]);
      now += 30_000;
      expect(await daemon.checkReminders()).toBe(0);

      const task = core.taskService.create({ repositoryId, title: "t", description: "" });
      moveTo(task.id, ["ANALYZING", "FAILED"]);
      daemon.forwardStatusChanges();
      expect(desktop.at(-1)).toBe("「t」が失敗になりました");
    });

    it("closes out a reply left half-written by a crash", async () => {
      core.secretaryMessages.append({ role: "secretary", content: "途中まで", pending: true });
      const daemon = new Keitrad(core, daemonPaths(dir), { run: async () => undefined, resume: async () => undefined }, { tickMs: 60_000 });
      await daemon.start();
      await daemon.stop();
      const [message] = core.secretaryMessages.recent(1);
      expect(message!.pending).toBe(false);
      expect(message!.content).toMatch(/^途中まで\n（Keitraが止まった/);
    });
  });
});
