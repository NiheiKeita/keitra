import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { EventRepository } from "../src/core/db/repositories/eventRepository.js";
import { MessageRepository } from "../src/core/db/repositories/messageRepository.js";
import { SessionRepository } from "../src/core/db/repositories/sessionRepository.js";
import { TaskService } from "../src/core/tasks/taskService.js";
import { MessageService } from "../src/core/tasks/messageService.js";
import { TaskWorktreeCoordinator } from "../src/core/git/taskWorktreeCoordinator.js";
import {
  ContainerModeUnavailableError,
  SecretaryFlow,
  type ContainerModeDeps,
} from "../src/core/secretary/secretaryFlow.js";
import type { TaskContainerCoordinator } from "../src/core/container/taskContainerCoordinator.js";
import type { ContainerVerifier, VerificationReport } from "../src/core/container/containerVerifier.js";
import { ReviewService } from "../src/core/review/reviewService.js";
import type { Reviewer } from "../src/core/review/reviewers.js";
import { defaultConfig } from "../src/core/config/configLoader.js";
import { ApprovalRepository } from "../src/core/db/repositories/approvalRepository.js";
import { CommandRepository } from "../src/core/db/repositories/commandRepository.js";
import { ApprovalService } from "../src/core/approvals/approvalService.js";
import { TaskCompletionCoordinator } from "../src/core/completion/taskCompletionCoordinator.js";
import { NoopNotifier } from "../src/core/notify/notifier.js";
import { ConcurrencyGate } from "../src/core/concurrency/concurrencyGate.js";
import type {
  AgentAdapter,
  AgentCapabilities,
  PermissionDecision,
  PermissionRequest,
  PromptResult,
  SessionOptions,
} from "../src/core/agent/agentAdapter.js";
import type { SessionUpdate } from "../src/core/agent/acpSchemas.js";

const execFileAsync = promisify(execFile);

class ScriptedAdapter implements AgentAdapter {
  private handler: ((u: SessionUpdate) => void) | null = null;
  private promptCount = 0;
  stopped = false;

  constructor(
    private readonly name: string,
    private readonly responses: string[],
  ) {}

  async initialize(): Promise<AgentCapabilities> {
    return { protocolVersion: 1, agentName: this.name };
  }

  sessionCwds: string[] = [];

  async newSession(opts: SessionOptions): Promise<{ sessionId: string }> {
    this.sessionCwds.push(opts.cwd);
    return { sessionId: `${this.name}-session` };
  }

  prompts: string[] = [];

  async prompt(_sessionId: string, message: string): Promise<PromptResult> {
    this.prompts.push(message);
    const text = this.responses[this.promptCount] ?? "";
    this.promptCount++;
    this.handler?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    return { stopReason: "end_turn" };
  }

  onUpdate(_sessionId: string, handler: (u: SessionUpdate) => void): void {
    this.handler = handler;
  }

  onPermissionRequest(_handler: (req: PermissionRequest) => Promise<PermissionDecision>): void {}

  async setMode(_sessionId: string, _modeId: string): Promise<void> {}

  async cancel(_sessionId: string): Promise<void> {}

  async stop(): Promise<void> {
    this.stopped = true;
  }
}

describe("SecretaryFlow", () => {
  let db: KeitraDatabase;
  let repoPath: string;
  let dataDir: string;
  let skillPath: string;
  let events: EventRepository;
  let messages: MessageRepository;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    db.prepare(`INSERT INTO repositories (id, name, path) VALUES ('repo-1', 'demo', '/tmp/demo')`).run();

    repoPath = mkdtempSync(join(tmpdir(), "keitra-flow-repo-"));
    dataDir = mkdtempSync(join(tmpdir(), "keitra-flow-data-"));
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoPath });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoPath });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoPath });
    writeFileSync(join(repoPath, "README.md"), "hello\n");
    await execFileAsync("git", ["add", "."], { cwd: repoPath });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoPath });

    skillPath = join(dataDir, "secretary.md");
    writeFileSync(skillPath, "---\nname: secretary\ndescription: test\n---\nYou are the secretary.");

    events = new EventRepository(db);
    messages = new MessageRepository(db);
  });

  afterEach(() => {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  function buildFlow(
    configOverrides: Partial<ReturnType<typeof defaultConfig>> = {},
    containerMode?: (tasks: TaskRepository) => ContainerModeDeps,
  ) {
    const tasks = new TaskRepository(db);
    const taskService = new TaskService(tasks, events);
    const messageService = new MessageService(messages, events);
    const sessions = new SessionRepository(db);
    const config = { ...defaultConfig(dataDir), ...configOverrides };
    const coordinator = new TaskWorktreeCoordinator(taskService, tasks, events, config);
    const approvals = new ApprovalRepository(db);
    const commands = new CommandRepository(db);
    const approvalService = new ApprovalService(approvals, events, taskService, new NoopNotifier());
    const completionCoordinator = new TaskCompletionCoordinator(
      taskService,
      messageService,
      events,
      approvals,
      commands,
      new NoopNotifier(),
      () => new ScriptedAdapter("secretary", ["変更ファイル: README.md\nテストは未設定です。"]),
      skillPath,
    );
    return new SecretaryFlow(
      taskService,
      coordinator,
      messageService,
      events,
      sessions,
      () =>
        new ScriptedAdapter("secretary", [
          JSON.stringify({
            title: "Fix login bug",
            description: "SSO is broken, fix it",
            priority: "high",
            skills: [],
            reasoning: "matches the report",
          }),
        ]),
      () => new ScriptedAdapter("claude-code", ["Fixed the bug by updating the auth check."]),
      skillPath,
      approvalService,
      completionCoordinator,
      new ConcurrencyGate(sessions, config),
      containerMode?.(tasks),
    );
  }

  function useContainerRuntime(): void {
    mkdirSync(join(repoPath, ".keitra"), { recursive: true });
    writeFileSync(join(repoPath, ".keitra", "repository.yaml"), "runtime: container\n");
  }

  function verified(passed: boolean | null, output = ""): VerificationReport {
    return {
      kind: "verified",
      ref: "refs/keitra/incoming/x",
      baseCommit: "a".repeat(40),
      headCommit: "b".repeat(40),
      commitCount: 1,
      changedFiles: ["src/auth.ts"],
      forbiddenFilesChanged: [],
      diff: "diff --git a/src/auth.ts b/src/auth.ts\n+fixed\n",
      test: passed === null ? null : { command: "npm test", passed, exitCode: passed ? 0 : 1, outputTail: output },
    };
  }

  function containerFlow(reports: VerificationReport[], reviewers: Reviewer[] = []) {
    const prepared: string[] = [];
    const containerNames: string[] = [];
    const workers: ScriptedAdapter[] = [];
    let verifications = 0;
    const flow = buildFlow({}, (tasks) => ({
      coordinator: {
        prepareTaskInContainer: async (task: { id: string }) => {
          prepared.push(task.id);
          return tasks.updateWorktree(task.id, `keitra/${task.id}`, null);
        },
      } as unknown as TaskContainerCoordinator,
      verifier: {
        verify: async () => reports[Math.min(verifications++, reports.length - 1)]!,
      } as unknown as ContainerVerifier,
      reviewService: new ReviewService(events, new MessageService(messages, events)),
      resolveReviewers: (names: string[]) =>
        names.map((n) => {
          const found = reviewers.find((r) => r.name === n);
          if (!found) throw new Error(`unknown reviewer "${n}"`);
          return found;
        }),
      workerAdapterFactory: (name: string) => {
        containerNames.push(name);
        const worker = new ScriptedAdapter("claude-code", ["Done.", "Fixed it.", "Tried again."]);
        workers.push(worker);
        return worker;
      },
    }));
    return { flow, prepared, containerNames, workers, verifications: () => verifications };
  }

  function scriptedReviewer(name: string, answers: string[]): Reviewer & { prompts: string[] } {
    const prompts: string[] = [];
    return {
      name,
      prompts,
      review: async (prompt: string) => {
        prompts.push(prompt);
        return answers[Math.min(prompts.length - 1, answers.length - 1)]!;
      },
    };
  }

  it("sends must-fix review findings back to the worker and reviews again", async () => {
    useContainerRuntime();
    const copilot = scriptedReviewer("copilot", [
      JSON.stringify({
        verdict: "changes_requested",
        summary: "null check missing",
        comments: [{ file: "src/auth.ts", line: 3, severity: "must", message: "token can be null" }],
      }),
      JSON.stringify({ verdict: "approve", summary: "ok", comments: [] }),
    ]);
    const { flow, workers } = containerFlow([verified(true)], [copilot]);
    const result = await flow.ask("please fix the login bug", {
      repoPath,
      repositoryId: "repo-1",
      reviewers: ["copilot"],
    });
    if (result.queued) throw new Error("expected the task to run immediately");

    expect(copilot.prompts).toHaveLength(2);
    expect(copilot.prompts[0]).toContain("+fixed");
    expect(workers[0]!.prompts).toHaveLength(2);
    expect(workers[0]!.prompts[1]).toContain("copilot: [must] src/auth.ts:3: token can be null");
    expect(result.task.status).toBe("DONE");
    const reviewerMessages = messages.listByTaskId(result.task.id).filter((m) => m.role === "reviewer");
    expect(reviewerMessages).toHaveLength(2);
  });

  it("does not let a reviewer that fails to run sink a verified task", async () => {
    useContainerRuntime();
    const broken: Reviewer = {
      name: "gemini",
      review: async () => {
        throw new Error("gemini: command not found");
      },
    };
    const { flow, workers } = containerFlow([verified(true)], [broken]);
    const result = await flow.ask("please fix the login bug", {
      repoPath,
      repositoryId: "repo-1",
      reviewers: ["gemini"],
    });
    if (result.queued) throw new Error("expected the task to run immediately");
    expect(workers[0]!.prompts).toHaveLength(1);
    expect(result.task.status).toBe("DONE");
  });

  it("refuses an unknown reviewer before the worker starts", async () => {
    useContainerRuntime();
    const { flow, workers } = containerFlow([verified(true)]);
    await expect(
      flow.ask("please fix the login bug", { repoPath, repositoryId: "repo-1", reviewers: ["nobody"] }),
    ).rejects.toThrow(/unknown reviewer/);
    expect(workers).toHaveLength(0);
  });

  it("retries with the test log when the outer check fails, then finishes when it passes", async () => {
    useContainerRuntime();
    const { flow, workers } = containerFlow([verified(false, "AssertionError: expected 2"), verified(true)]);
    const result = await flow.ask("please fix the login bug", { repoPath, repositoryId: "repo-1" });
    if (result.queued) throw new Error("expected the task to run immediately");

    expect(workers).toHaveLength(1);
    expect(workers[0]!.prompts).toHaveLength(2);
    expect(workers[0]!.prompts[1]).toContain("AssertionError: expected 2");
    expect(result.task.status).toBe("DONE");
    const retries = events.listByTaskId(result.task.id).filter((e) => e.event === "AUTO_RETRY_STARTED");
    expect(retries).toHaveLength(1);
  });

  it("stops retrying after max_attempts and fails the task", async () => {
    useContainerRuntime();
    const { flow, workers, verifications } = containerFlow([verified(false, "still broken")]);
    const result = await flow.ask("please fix the login bug", { repoPath, repositoryId: "repo-1" });
    if (result.queued) throw new Error("expected the task to run immediately");

    expect(workers[0]!.prompts).toHaveLength(3);
    expect(verifications()).toBe(3);
    expect(result.task.status).toBe("FAILED");
  });

  it("does not retry a result the worker cannot fix by itself", async () => {
    useContainerRuntime();
    const { flow, workers } = containerFlow([{ kind: "rejected", reason: "bundle too large" }]);
    const result = await flow.ask("please fix the login bug", { repoPath, repositoryId: "repo-1" });
    if (result.queued) throw new Error("expected the task to run immediately");
    expect(workers[0]!.prompts).toHaveLength(1);
    expect(result.task.status).toBe("FAILED");
  });

  it("runs the worker inside the task container when the repository sets runtime: container", async () => {
    useContainerRuntime();
    const { flow, prepared, containerNames, workers } = containerFlow([verified(null)]);

    const result = await flow.ask("please fix the login bug", { repoPath, repositoryId: "repo-1" });
    if (result.queued) throw new Error("expected the task to run immediately");

    expect(prepared).toEqual([result.task.id]);
    expect(containerNames).toEqual([`keitra-task-${result.task.id}`]);
    expect(workers[0]!.sessionCwds).toEqual(["/workspace"]);
    expect(result.task.status).toBe("DONE");
    const eventTypes = events.listByTaskId(result.task.id).map((e) => e.event);
    expect(eventTypes).not.toContain("WORKTREE_CREATED");
  });

  it("refuses runtime: container when container mode is not wired in", async () => {
    useContainerRuntime();
    const flow = buildFlow();
    await expect(
      flow.ask("please fix the login bug", { repoPath, repositoryId: "repo-1" }),
    ).rejects.toBeInstanceOf(ContainerModeUnavailableError);
  });

  it("creates a task, advances it to WORKING, and runs the worker without FK errors", async () => {
    const flow = buildFlow();
    const result = await flow.ask("please fix the login bug", {
      repoPath,
      repositoryId: "repo-1",
    });

    if (result.queued) throw new Error("expected the task to run immediately, not be queued");
    expect(result.task.status).toBe("DONE");
    expect(result.plan.plan.title).toBe("Fix login bug");
    expect(result.agentStopReason).toBe("end_turn");

    const taskMessages = messages.listByTaskId(result.task.id);
    // secretary's plan-context message, the agent's response, then the
    // secretary's completion summary.
    expect(taskMessages.map((m) => m.role)).toEqual(["secretary", "agent", "secretary"]);
    // messages.session_id must reference our own agent_sessions row, not the
    // ACP bridge's session id — this previously violated the FK constraint.
    expect(taskMessages[0]!.sessionId).not.toBe("claude-code-session");
  });

  it("records SECRETARY_PLAN_CREATED, WORKTREE_CREATED, and both AGENT_SESSION_* events", async () => {
    const flow = buildFlow();
    const result = await flow.ask("please fix the login bug", {
      repoPath,
      repositoryId: "repo-1",
    });
    const eventTypes = events.listByTaskId(result.task.id).map((e) => e.event);
    expect(eventTypes).toContain("SECRETARY_PLAN_CREATED");
    expect(eventTypes).toContain("WORKTREE_CREATED");
    expect(eventTypes).toContain("AGENT_SESSION_STARTED");
    expect(eventTypes).toContain("AGENT_SESSION_ENDED");
  });

  it("streams the worker's response via onAgentText", async () => {
    const flow = buildFlow();
    let streamed = "";
    await flow.ask("please fix the login bug", {
      repoPath,
      repositoryId: "repo-1",
      onAgentText: (chunk) => {
        streamed += chunk;
      },
    });
    expect(streamed).toBe("Fixed the bug by updating the auth check.");
  });

  it("stays queued (PREPARING) instead of running when capacity is exhausted", async () => {
    const flow = buildFlow({ max_running_agents: 0 });
    const result = await flow.ask("please fix the login bug", {
      repoPath,
      repositoryId: "repo-1",
    });

    if (!result.queued) throw new Error("expected the task to be queued");
    expect(result.task.status).toBe("PREPARING");
    expect(result.reason).toMatch(/max_running_agents/);
    const eventTypes = events.listByTaskId(result.task.id).map((e) => e.event);
    expect(eventTypes).toContain("TASK_QUEUED_FOR_CAPACITY");
    expect(eventTypes).not.toContain("AGENT_SESSION_STARTED");
  });

  it("resumeQueuedTask runs a previously-queued task once capacity is available", async () => {
    const flow = buildFlow({ max_running_agents: 0 });
    const queuedResult = await flow.ask("please fix the login bug", {
      repoPath,
      repositoryId: "repo-1",
    });
    if (!queuedResult.queued) throw new Error("expected the task to be queued");

    // Capacity is still 0 -> resuming should report queued again.
    const stillQueued = await flow.resumeQueuedTask(queuedResult.task.id, { repoPath });
    expect("queued" in stillQueued && stillQueued.queued).toBe(true);

    // A flow built with real capacity should be able to resume it.
    const flowWithCapacity = buildFlow({ max_running_agents: 10 });
    const resumed = await flowWithCapacity.resumeQueuedTask(queuedResult.task.id, { repoPath });
    if ("queued" in resumed) throw new Error("expected the task to actually run this time");
    expect(resumed.task.status).toBe("DONE");
    expect(resumed.stopReason).toBe("end_turn");
  });
});
