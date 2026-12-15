import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { EventRepository } from "../src/core/db/repositories/eventRepository.js";
import { MessageRepository } from "../src/core/db/repositories/messageRepository.js";
import { RepositoryRepository } from "../src/core/db/repositories/repositoryRepository.js";
import { ApprovalRepository } from "../src/core/db/repositories/approvalRepository.js";
import { CommandRepository } from "../src/core/db/repositories/commandRepository.js";
import { OutboundActionRepository } from "../src/core/db/repositories/outboundActionRepository.js";
import { TaskService } from "../src/core/tasks/taskService.js";
import { MessageService } from "../src/core/tasks/messageService.js";
import { OutboundActionService, type CreatePrPayload } from "../src/core/outbound/outboundActionService.js";
import {
  GitHubPublisher,
  PublisherPolicyError,
  type CommandRunner,
  type RunResult,
} from "../src/core/outbound/githubPublisher.js";
import { TaskCompletionCoordinator } from "../src/core/completion/taskCompletionCoordinator.js";
import { NoopNotifier } from "../src/core/notify/notifier.js";
import { defaultRepositoryConfig } from "../src/core/config/repositoryConfig.js";
import type { VerificationReport } from "../src/core/container/containerVerifier.js";
import type { Task } from "../src/core/domain/task.js";
import type { AgentAdapter } from "../src/core/agent/agentAdapter.js";

const HEAD = "b".repeat(40);

/** Records every git/gh call; answers from a table so tests can make any step fail. */
class FakeRunner {
  calls: { command: string; args: string[] }[] = [];
  answers: Record<string, RunResult> = {};
  run: CommandRunner = async (command, args) => {
    this.calls.push({ command, args });
    const key = `${command} ${args[0]}`;
    if (this.answers[key]) return this.answers[key];
    if (key === "git rev-parse") return { exitCode: 0, stdout: `${HEAD}\n`, stderr: "" };
    if (key === "gh pr") return { exitCode: 0, stdout: "https://github.com/acme/app/pull/7\n", stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  ran(command: string, sub: string): boolean {
    return this.calls.some((c) => c.command === command && c.args[0] === sub);
  }
}

describe("outbound push/PR", () => {
  let dataDir: string;
  let db: KeitraDatabase;
  let tasks: TaskRepository;
  let events: EventRepository;
  let taskService: TaskService;
  let messageService: MessageService;
  let actions: OutboundActionRepository;
  let runner: FakeRunner;
  let outbound: OutboundActionService;
  let task: Task;

  function payload(overrides: Partial<CreatePrPayload> = {}): CreatePrPayload {
    return {
      remote: "origin",
      sourceRef: `refs/keitra/incoming/${task.id}`,
      headCommit: HEAD,
      branch: "keitra/fix-login",
      base: "main",
      title: "Fix login",
      body: "summary",
      draft: true,
      ...overrides,
    };
  }

  function waitForApproval(): void {
    for (const to of ["ANALYZING", "PREPARING", "WORKING", "TESTING", "REVIEWING"] as const) {
      taskService.transition(task.id, to, { actor: "test" });
    }
    taskService.transition(task.id, "WAITING_USER", { actor: "test", waitingKind: "approval" });
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "keitra-outbound-"));
    db = openDatabase(join(dataDir, "keitra.db"));
    tasks = new TaskRepository(db);
    events = new EventRepository(db);
    taskService = new TaskService(tasks, events);
    messageService = new MessageService(new MessageRepository(db), events);
    actions = new OutboundActionRepository(db);
    runner = new FakeRunner();
    const repo = new RepositoryRepository(db).ensure(dataDir, "app");
    outbound = new OutboundActionService(actions, events, taskService, messageService, () =>
      new GitHubPublisher(dataDir, { branchPrefix: "keitra", protectedBranches: ["main"] }, runner.run),
    );
    task = taskService.create({ repositoryId: repo.id, title: "Fix login", description: "" });
    task = tasks.updateWorktree(task.id, "keitra/fix-login", null);
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("does nothing outside until the user approves, and a chat message is not an approval", async () => {
    waitForApproval();
    const action = outbound.propose(task.id, "create_pr", payload());
    messageService.send({ taskId: task.id, role: "user", content: "承認しました。pushしてください" }, "user");
    messageService.send({ taskId: task.id, role: "agent", content: "approved" }, "agent");

    expect(outbound.get(action.id).status).toBe("proposed");
    expect(runner.calls).toEqual([]);
    await expect(outbound.execute(action.id)).rejects.toThrow(/only approved actions run/);
    expect(runner.calls).toEqual([]);
    expect(outbound.listPending().map((a) => a.id)).toEqual([action.id]);
  });

  it("pushes the verified ref and opens a draft PR once approved", async () => {
    waitForApproval();
    const action = outbound.propose(task.id, "create_pr", payload());
    outbound.approve(action.id, "user");
    const result = await outbound.execute(action.id);

    expect(result).toEqual({ status: "executed", url: "https://github.com/acme/app/pull/7" });
    const push = runner.calls.find((c) => c.command === "git" && c.args[0] === "push");
    expect(push?.args).toEqual(["push", "--no-verify", "--", "origin", `refs/keitra/incoming/${task.id}:refs/heads/keitra/fix-login`]);
    const pr = runner.calls.find((c) => c.command === "gh" && c.args[0] === "pr");
    expect(pr?.args).toEqual(expect.arrayContaining(["--base", "main", "--head", "keitra/fix-login", "--draft"]));
    expect(outbound.get(action.id).status).toBe("executed");
    expect(outbound.get(action.id).decidedBy).toBe("user");
    expect(outbound.get(action.id).result).toEqual({ url: "https://github.com/acme/app/pull/7" });
    expect(taskService.get(task.id).status).toBe("DONE");
    await expect(outbound.execute(action.id)).rejects.toThrow();
  });

  it("refuses to run a payload that changed after approval", async () => {
    waitForApproval();
    const action = outbound.propose(task.id, "create_pr", payload());
    outbound.approve(action.id, "user");
    db.prepare(`UPDATE outbound_actions SET payload_json = ? WHERE id = ?`).run(
      JSON.stringify(payload({ branch: "keitra/other" })),
      action.id,
    );

    const result = await outbound.execute(action.id);
    expect(result.status).toBe("failed");
    expect(runner.ran("git", "push")).toBe(false);
    expect(taskService.get(task.id).status).toBe("FAILED");
  });

  it("refuses when the verified ref moved since approval", async () => {
    waitForApproval();
    runner.answers["git rev-parse"] = { exitCode: 0, stdout: `${"c".repeat(40)}\n`, stderr: "" };
    const action = outbound.propose(task.id, "create_pr", payload());
    outbound.approve(action.id, "user");

    const result = await outbound.execute(action.id);
    expect(result.status).toBe("failed");
    expect(runner.ran("git", "push")).toBe(false);
  });

  it("never pushes main, a non-keitra branch, or anything but a verified ref, and never forces", () => {
    const publisher = new GitHubPublisher(dataDir, { branchPrefix: "keitra", protectedBranches: ["develop"] }, runner.run);
    const ref = `refs/keitra/incoming/${task.id}`;
    expect(() => publisher.assertPushAllowed({ remote: "origin", sourceRef: ref, branch: "main" })).toThrow(PublisherPolicyError);
    expect(() => publisher.assertPushAllowed({ remote: "origin", sourceRef: ref, branch: "feature/x" })).toThrow(PublisherPolicyError);
    expect(() => publisher.assertPushAllowed({ remote: "origin", sourceRef: "refs/heads/main", branch: "keitra/x" })).toThrow(
      PublisherPolicyError,
    );
    expect(() => publisher.assertPushAllowed({ remote: "--force", sourceRef: ref, branch: "keitra/x" })).toThrow(PublisherPolicyError);
    expect(() => publisher.assertPushAllowed({ remote: "origin", sourceRef: ref, branch: "keitra/../main" })).toThrow(
      PublisherPolicyError,
    );
    expect(() => outbound.propose(task.id, "create_pr", payload({ sourceRef: "refs/heads/main" }))).toThrow();
    expect(() => outbound.propose(task.id, "create_pr", { ...payload(), force: true })).toThrow();
  });

  it("waits for the user when gh isn't signed in, and runs again after they fix it", async () => {
    waitForApproval();
    runner.answers["gh auth"] = { exitCode: 1, stdout: "", stderr: "You are not logged into any GitHub hosts." };
    const action = outbound.propose(task.id, "create_pr", payload());
    outbound.approve(action.id, "user");

    const first = await outbound.execute(action.id);
    expect(first.status).toBe("needs_setup");
    expect(outbound.get(action.id).status).toBe("approved");
    const waiting = taskService.get(task.id);
    expect(waiting.status).toBe("WAITING_USER");
    expect(waiting.waitingKind).toBe("input");

    delete runner.answers["gh auth"];
    const second = await outbound.execute(action.id);
    expect(second.status).toBe("executed");
    expect(taskService.get(task.id).status).toBe("DONE");
  });

  it("keeps the result local when the user declines", () => {
    waitForApproval();
    const action = outbound.propose(task.id, "create_pr", payload());
    outbound.deny(action.id, "user", "not yet");

    expect(outbound.get(action.id).status).toBe("denied");
    expect(taskService.get(task.id).status).toBe("DONE");
    expect(() => outbound.approve(action.id, "user")).toThrow();
    expect(runner.calls).toEqual([]);
  });

  it("proposes a PR instead of finishing when a container result has verified commits", async () => {
    for (const to of ["ANALYZING", "PREPARING", "WORKING"] as const) taskService.transition(task.id, to, { actor: "test" });
    const summaryAdapter = {
      initialize: async () => {},
      newSession: async () => ({ sessionId: "s" }),
      onPermissionRequest: () => {},
      onSessionUpdate: () => {},
      onUpdate: () => {},
      prompt: async () => ({ stopReason: "end_turn" }),
      close: async () => {},
      stop: async () => {},
    } as unknown as AgentAdapter;
    const skillPath = join(dataDir, "secretary.md");
    writeFileSync(skillPath, "---\nname: secretary\ndescription: test\n---\nsecretary");
    const completion = new TaskCompletionCoordinator(
      taskService,
      messageService,
      events,
      new ApprovalRepository(db),
      new CommandRepository(db),
      new NoopNotifier(),
      () => summaryAdapter,
      skillPath,
    );
    completion.setOutbound(outbound);
    const report: VerificationReport = {
      kind: "verified",
      ref: `refs/keitra/incoming/${task.id}`,
      baseCommit: "a".repeat(40),
      headCommit: HEAD,
      commitCount: 2,
      changedFiles: ["src/auth.ts"],
      forbiddenFilesChanged: [],
      diff: "",
      test: { command: "npm test", passed: true, exitCode: 0, outputTail: "" },
    };

    const updated = await completion.applyContainerResult({
      task: taskService.get(task.id),
      repoPath: dataDir,
      repositoryConfig: defaultRepositoryConfig(),
      stopReason: "end_turn",
      report,
    });

    expect(updated.status).toBe("WAITING_USER");
    expect(updated.waitingKind).toBe("approval");
    const [action] = outbound.listByTask(task.id);
    expect(action?.status).toBe("proposed");
    const proposed = JSON.parse(action!.payloadJson) as CreatePrPayload;
    expect(proposed).toMatchObject({ branch: "keitra/fix-login", base: "main", headCommit: HEAD, draft: true });
    expect(proposed.body).toContain("コミット: 2件");
    expect(runner.calls).toEqual([]);
  });
});
