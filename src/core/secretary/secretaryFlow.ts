import type { AgentAdapter, PermissionRequest } from "../agent/agentAdapter.js";
import type { Task } from "../domain/task.js";
import type { TaskService } from "../tasks/taskService.js";
import type { MessageService } from "../tasks/messageService.js";
import type { TaskWorktreeCoordinator } from "../git/taskWorktreeCoordinator.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import type { SessionRepository } from "../db/repositories/sessionRepository.js";
import type { ApprovalService } from "../approvals/approvalService.js";
import type { TaskCompletionCoordinator } from "../completion/taskCompletionCoordinator.js";
import type { ConcurrencyGate } from "../concurrency/concurrencyGate.js";
import { loadRepositoryConfig } from "../config/repositoryConfig.js";
import type { TaskContainerCoordinator } from "../container/taskContainerCoordinator.js";
import {
  isRetriable,
  type ContainerVerifier,
  type VerificationReport,
} from "../container/containerVerifier.js";
import { CONTAINER_WORKSPACE, containerNameFor } from "../container/containerRuntime.js";
import type { Reviewer } from "../review/reviewers.js";
import { reviewFeedbackPrompt, type ReviewService } from "../review/reviewService.js";
import { Secretary, type SecretaryPlanResult } from "./secretary.js";

export interface AskResult {
  queued: false;
  task: Task;
  plan: SecretaryPlanResult;
  agentStopReason: string;
}

export interface QueuedResult {
  queued: true;
  task: Task;
  plan: SecretaryPlanResult;
  reason: string;
}

/**
 * Dependencies for repositories with `runtime: container` in .keitra.yml.
 * Without them, such a repository is refused rather than silently run on
 * the host.
 */
export interface ContainerModeDeps {
  coordinator: TaskContainerCoordinator;
  verifier: ContainerVerifier;
  reviewService: ReviewService;
  /** Turns reviewer names into reviewers; throws on an unknown name. */
  resolveReviewers: (names: string[]) => Reviewer[];
  /** Builds the working agent so it runs inside the named task container. */
  workerAdapterFactory: (containerName: string) => AgentAdapter;
}

export class ContainerModeUnavailableError extends Error {
  constructor() {
    super(
      "This repository sets runtime: container, but container mode is not available. Check `keitra doctor` for Docker.",
    );
    this.name = "ContainerModeUnavailableError";
  }
}

/** What the worker is told when the outer check fails in a way it can fix. */
export function retryPromptFor(report: VerificationReport): string {
  if (report.kind === "uncommitted") {
    return [
      "外側の検証で、コミットされていない変更が見つかりました。",
      `対象: ${report.files.join(", ")}`,
      "必要な変更はコミットし、不要なものは取り消してください。コミットだけが取り込まれます。",
    ].join("\n");
  }
  if (report.kind === "verified" && report.test && !report.test.passed) {
    return [
      `外側の検証でテストが失敗しました（コマンド: ${report.test.command}、終了コード: ${report.test.exitCode}）。`,
      "テストはネットワークを切った新しいコンテナで、あなたのコミットだけを使って実行しています。",
      "出力の末尾:",
      "```",
      report.test.outputTail,
      "```",
      "原因を直してコミットしてください。テストを消したり弱めたりはしないでください。",
    ].join("\n");
  }
  throw new Error(`not a retriable verification result: ${report.kind}`);
}

export interface AskOptions {
  repoPath: string;
  repositoryId: string;
  /** Called with each streamed chunk of the working agent's response, for live output. */
  onAgentText?: (chunk: string) => void;
  /** Overrides the repository's review.reviewers for this run (runtime: container only). */
  reviewers?: string[];
}

/** A verified change worth showing to reviewers: real commits, nothing forbidden, tests not failing. */
function reviewable(report: VerificationReport | null): report is Extract<VerificationReport, { kind: "verified" }> {
  return (
    report?.kind === "verified" &&
    report.commitCount > 0 &&
    report.forbiddenFilesChanged.length === 0 &&
    (report.test === null || report.test.passed)
  );
}

/**
 * The end-to-end flow behind `keitra ask`: the secretary plans the task,
 * the plan is persisted (task + worktree + skills + SECRETARY_PLAN_CREATED
 * event). If capacity allows (see ConcurrencyGate), the working agent is
 * started immediately with the plan's description as its first prompt;
 * otherwise the task stays in PREPARING — ready to run, waiting for a slot —
 * and `keitra queue:process` (or another `ask`/`queue:process` invocation
 * later) is what actually resumes it. There is no daemon that does this on
 * its own (see Phase 8's README note).
 */
export class SecretaryFlow {
  constructor(
    private readonly taskService: TaskService,
    private readonly taskWorktrees: TaskWorktreeCoordinator,
    private readonly messageService: MessageService,
    private readonly events: EventRepository,
    private readonly sessions: SessionRepository,
    private readonly secretaryAdapterFactory: () => AgentAdapter,
    private readonly workerAdapterFactory: () => AgentAdapter,
    private readonly secretarySkillPath: string,
    private readonly approvalService: ApprovalService,
    private readonly completionCoordinator: TaskCompletionCoordinator,
    private readonly concurrencyGate: ConcurrencyGate,
    private readonly containerMode?: ContainerModeDeps,
  ) {}

  private usesContainer(repoPath: string): boolean {
    if (loadRepositoryConfig(repoPath).runtime !== "container") return false;
    if (!this.containerMode) throw new ContainerModeUnavailableError();
    return true;
  }

  /** Reviewers for a run; throws on an unknown name. Only container tasks are reviewed. */
  private reviewersFor(opts: { repoPath: string; reviewers?: string[] }): Reviewer[] {
    if (!this.usesContainer(opts.repoPath)) return [];
    return this.containerMode!.resolveReviewers(
      opts.reviewers ?? loadRepositoryConfig(opts.repoPath).review.reviewers,
    );
  }

  /** Gives the task its working copy: a host worktree, or a task container. */
  private async prepareWorkspace(
    task: Task,
    input: { repoPath: string; explicitSkills?: string[] },
    actor: string,
  ): Promise<Task> {
    if (this.usesContainer(input.repoPath)) {
      return this.containerMode!.coordinator.prepareTaskInContainer(task, input, actor);
    }
    return this.taskWorktrees.prepareTaskWithWorktree(task, input, actor);
  }

  async ask(userRequest: string, opts: AskOptions): Promise<AskResult | QueuedResult> {
    // Fail before planning, so a misconfigured repository or a typo in a
    // reviewer name leaves no half-made task.
    this.reviewersFor(opts);
    const secretary = new Secretary(this.secretaryAdapterFactory(), this.secretarySkillPath);
    const plan = await secretary.plan(userRequest, { cwd: opts.repoPath });

    const created = this.taskService.create(
      {
        repositoryId: opts.repositoryId,
        title: plan.plan.title,
        description: plan.plan.description,
        priority: plan.plan.priority,
      },
      "secretary",
    );
    const task = await this.prepareWorkspace(
      created,
      { repoPath: opts.repoPath, explicitSkills: plan.plan.skills },
      "secretary",
    );

    return this.executePlannedTask(task, plan, userRequest, opts);
  }

  async runSavedTask(
    taskId: string,
    userRequest: string,
    opts: AskOptions,
  ): Promise<AskResult | QueuedResult> {
    let existingTask = this.taskService.get(taskId);
    if (existingTask.status === "QUEUED") {
      existingTask = this.taskService.transition(existingTask.id, "ANALYZING", {
        actor: "secretary",
        reason: "secretary is planning saved conversation request",
      });
    } else if (existingTask.status !== "ANALYZING") {
      existingTask = this.taskService.reopen(existingTask.id, {
        actor: "secretary",
        reason: "continuing saved conversation request",
      });
    }

    const secretary = new Secretary(this.secretaryAdapterFactory(), this.secretarySkillPath);
    const plan = await secretary.plan(userRequest, { cwd: opts.repoPath });
    const task = await this.prepareWorkspace(
      existingTask,
      {
        repoPath: opts.repoPath,
        explicitSkills: plan.plan.skills,
      },
      "secretary",
    );

    return this.executePlannedTask(task, plan, userRequest, opts);
  }

  async runSavedTaskDirect(
    taskId: string,
    userRequest: string,
    opts: AskOptions,
  ): Promise<{ task: Task; stopReason: string } | { queued: true; reason: string }> {
    let task = this.taskService.get(taskId);
    if (task.status === "QUEUED") {
      task = this.taskService.transition(task.id, "ANALYZING", {
        actor: "system",
        reason: "preparing saved conversation request",
      });
    } else if (task.status !== "ANALYZING") {
      task = this.taskService.reopen(task.id, {
        actor: "system",
        reason: "continuing saved conversation request",
      });
    }

    const preparedTask = await this.prepareWorkspace(
      task,
      { repoPath: opts.repoPath },
      "system",
    );
    const prepared = this.taskService.transition(preparedTask.id, "PREPARING", {
      actor: "system",
      reason: "worktree ready",
    });

    const decision = this.concurrencyGate.check(opts.repositoryId);
    if (!decision.allowed) {
      this.events.append({
        event: "TASK_QUEUED_FOR_CAPACITY",
        taskId: prepared.id,
        actor: "system",
        data: { reason: decision.reason },
      });
      return { queued: true, reason: decision.reason! };
    }

    return this.runWorkingAgent(prepared, {
      repoPath: opts.repoPath,
      userRequest,
      description: userRequest,
      onAgentText: opts.onAgentText,
      reviewers: opts.reviewers,
    });
  }

  private async executePlannedTask(
    task: Task,
    plan: SecretaryPlanResult,
    userRequest: string,
    opts: AskOptions,
  ): Promise<AskResult | QueuedResult> {
    this.events.append({
      event: "SECRETARY_PLAN_CREATED",
      taskId: task.id,
      actor: "secretary",
      data: {
        reasoning: plan.plan.reasoning,
        retried: plan.retried,
        skills: plan.plan.skills,
        rawResponse: plan.rawResponse,
      },
    });

    if (task.status === "QUEUED") {
      this.taskService.transition(task.id, "ANALYZING", {
        actor: "secretary",
        reason: "secretary produced a plan",
      });
    }
    const prepared = this.taskService.transition(task.id, "PREPARING", {
      actor: "secretary",
      reason: "worktree and skills ready",
    });

    const decision = this.concurrencyGate.check(opts.repositoryId);
    if (!decision.allowed) {
      this.events.append({
        event: "TASK_QUEUED_FOR_CAPACITY",
        taskId: task.id,
        actor: "system",
        data: { reason: decision.reason },
      });
      return { queued: true, task: prepared, plan, reason: decision.reason! };
    }

    const { task: finalTask, stopReason } = await this.runWorkingAgent(prepared, {
      repoPath: opts.repoPath,
      userRequest,
      description: plan.plan.description,
      onAgentText: opts.onAgentText,
      reviewers: opts.reviewers,
    });

    return { queued: false, task: finalTask, plan, agentStopReason: stopReason };
  }

  /** Resumes a task that was left in PREPARING by `ask()` because capacity wasn't available. */
  async resumeQueuedTask(
    taskId: string,
    opts: { repoPath: string; onAgentText?: (chunk: string) => void },
  ): Promise<{ task: Task; stopReason: string } | { queued: true; reason: string }> {
    const task = this.taskService.get(taskId);
    const decision = this.concurrencyGate.check(task.repositoryId);
    if (!decision.allowed) {
      return { queued: true, reason: decision.reason! };
    }
    return this.runWorkingAgent(task, {
      repoPath: opts.repoPath,
      userRequest: task.title,
      description: task.description,
      onAgentText: opts.onAgentText,
    });
  }

  private async runWorkingAgent(
    task: Task,
    opts: {
      repoPath: string;
      userRequest: string;
      description: string;
      onAgentText?: (chunk: string) => void;
      reviewers?: string[];
    },
  ): Promise<{ task: Task; stopReason: string }> {
    const inContainer = this.usesContainer(opts.repoPath);
    const repositoryConfig = loadRepositoryConfig(opts.repoPath);
    const reviewers = this.reviewersFor(opts);
    this.taskService.transition(task.id, "WORKING", {
      actor: "secretary",
      reason: "launching working agent",
    });

    const worker = inContainer
      ? this.containerMode!.workerAdapterFactory(containerNameFor(task.id))
      : this.workerAdapterFactory();
    const runtime = inContainer ? "container" : "host";
    worker.onPermissionRequest((req: PermissionRequest) =>
      this.approvalService.handle(task.id, req, { runtime }),
    );
    const caps = await worker.initialize();
    const { sessionId } = await worker.newSession({
      cwd: inContainer ? CONTAINER_WORKSPACE : task.worktreePath!,
    });
    const session = this.sessions.create({ taskId: task.id, agent: "claude-code" });
    this.events.append({
      event: "AGENT_SESSION_STARTED",
      taskId: task.id,
      actor: caps.agentName,
      target: sessionId,
      data: {},
    });

    this.messageService.send(
      { taskId: task.id, sessionId: session.id, role: "secretary", content: opts.description },
      "secretary",
    );

    // Each turn's reply is written to the DB while it streams, so the TUI shows it live.
    let agentMessage: ReturnType<MessageService["stream"]> | null = null;
    worker.onUpdate(sessionId, (update) => {
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = (update as { content?: { text?: string } }).content;
        const text = content?.text ?? "";
        agentMessage?.append(text);
        opts.onAgentText?.(text);
      }
    });
    const runTurn = async (message: string): Promise<string> => {
      agentMessage = this.messageService.stream(
        { taskId: task.id, sessionId: session.id, role: "agent" },
        "claude-code",
      );
      try {
        return (await worker.prompt(sessionId, message)).stopReason;
      } finally {
        agentMessage.finish();
        agentMessage = null;
      }
    };

    let stopReason: string;
    let report: VerificationReport | null = null;
    let unresolvedFindings: string[] = [];

    const sendAsSecretary = (content: string): void => {
      this.messageService.send({ taskId: task.id, sessionId: session.id, role: "secretary", content }, "secretary");
    };
    // The outer check, and the automatic retries it allows.
    const verifyWithRetries = async (): Promise<VerificationReport> => {
      const verifier = this.containerMode!.verifier;
      let current = await verifier.verify(this.taskService.get(task.id), opts.repoPath, repositoryConfig);
      for (
        let attempt = 1;
        attempt <= repositoryConfig.auto_retry.max_attempts && stopReason === "end_turn" && isRetriable(current);
        attempt++
      ) {
        const retryPrompt = retryPromptFor(current);
        this.events.append({
          event: "AUTO_RETRY_STARTED",
          taskId: task.id,
          actor: "secretary",
          data: { attempt, maxAttempts: repositoryConfig.auto_retry.max_attempts, reason: current.kind },
        });
        sendAsSecretary(retryPrompt);
        stopReason = await runTurn(retryPrompt);
        current = await verifier.verify(this.taskService.get(task.id), opts.repoPath, repositoryConfig);
      }
      return current;
    };

    try {
      stopReason = await runTurn(opts.description || opts.userRequest);
      if (inContainer) {
        report = await verifyWithRetries();
        // Review by the chosen reviewers; their must-fix findings go back to the worker.
        for (let round = 1; reviewers.length > 0 && stopReason === "end_turn" && reviewable(report); round++) {
          const result = await this.containerMode!.reviewService.review(this.taskService.get(task.id), reviewers, {
            diff: report.diff,
            testCommand: report.test?.command ?? null,
            testPassed: report.test ? report.test.passed : null,
            blockOn: repositoryConfig.review.block_on,
            round,
          });
          unresolvedFindings = result.blocking;
          if (result.blocking.length === 0 || round > repositoryConfig.review.max_rounds) break;
          const feedback = reviewFeedbackPrompt(result.blocking);
          sendAsSecretary(feedback);
          stopReason = await runTurn(feedback);
          report = await verifyWithRetries();
          unresolvedFindings = [];
        }
      }
    } finally {
      this.sessions.updateStatus(session.id, "stopped");
      this.events.append({
        event: "AGENT_SESSION_ENDED",
        taskId: task.id,
        actor: caps.agentName,
        target: sessionId,
        data: {},
      });
      await worker.stop();
    }

    const completionInput = {
      task: this.taskService.get(task.id),
      repoPath: opts.repoPath,
      repositoryConfig,
      stopReason,
    };
    const finalTask = report
      ? await this.completionCoordinator.applyContainerResult({ ...completionInput, report, unresolvedFindings })
      : await this.completionCoordinator.evaluateAndApply(completionInput);

    return { task: finalTask, stopReason };
  }
}
