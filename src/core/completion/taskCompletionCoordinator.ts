import { minimatch } from "minimatch";
import type { Task } from "../domain/task.js";
import type { RepositoryConfig } from "../config/repositoryConfig.js";
import type { TaskService } from "../tasks/taskService.js";
import type { MessageService } from "../tasks/messageService.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import type { ApprovalRepository } from "../db/repositories/approvalRepository.js";
import type { CommandRepository } from "../db/repositories/commandRepository.js";
import type { Notifier } from "../notify/notifier.js";
import type { AgentAdapter } from "../agent/agentAdapter.js";
import { WorktreeManager } from "../git/worktreeManager.js";
import { runTestCommand } from "./testRunner.js";
import { evaluateCompletion, type CompletionOutcome } from "./completionEvaluator.js";
import { Secretary } from "../secretary/secretary.js";
import type { VerificationReport } from "../container/containerVerifier.js";
import type { OutboundActionService } from "../outbound/outboundActionService.js";

export interface CompletionInput {
  task: Task;
  repoPath: string;
  repositoryConfig: RepositoryConfig;
  stopReason: string;
}

/**
 * Decides whether a task's working-agent turn amounts to DONE / FAILED /
 * still-WAITING_USER, applies the transition, runs the configured
 * test_command, and (for DONE/FAILED) asks the secretary for a completion
 * summary and sends a notification.
 */
export class TaskCompletionCoordinator {
  constructor(
    private readonly taskService: TaskService,
    private readonly messageService: MessageService,
    private readonly events: EventRepository,
    private readonly approvals: ApprovalRepository,
    private readonly commands: CommandRepository,
    private readonly notifier: Notifier,
    private readonly secretaryAdapterFactory: () => AgentAdapter,
    private readonly secretarySkillPath: string,
    private readonly worktrees: WorktreeManager = new WorktreeManager(),
  ) {}

  private outbound: OutboundActionService | null = null;

  /** Container results with commits get a push/PR proposed through this. */
  setOutbound(outbound: OutboundActionService): void {
    this.outbound = outbound;
  }

  async evaluateAndApply(input: CompletionInput): Promise<Task> {
    const { task, repoPath, repositoryConfig, stopReason } = input;
    const changedFiles = task.worktreePath ? await this.worktrees.changedFiles(task.worktreePath) : [];

    const forbiddenFilesChanged = changedFiles.filter((file) =>
      repositoryConfig.forbidden_paths.some((pattern) => minimatch(file, pattern)),
    );

    let testResult: { passed: boolean } | null = null;
    if (repositoryConfig.test_command && task.worktreePath) {
      const result = await runTestCommand(repositoryConfig.test_command, task.worktreePath);
      const recorded = this.commands.record(task.id, result.command, result.exitCode);
      this.commands.recordTestResult(
        task.id,
        recorded.id,
        result.passed,
        result.passed ? "passed" : `exit code ${result.exitCode}`,
      );
      this.events.append({
        event: "TEST_RESULT_RECORDED",
        taskId: task.id,
        actor: "system",
        data: { command: result.command, exitCode: result.exitCode, passed: result.passed },
      });
      testResult = { passed: result.passed };
    }

    const pendingApprovals = this.approvals.countPending(task.id);
    const outcome = evaluateCompletion({
      stopReason,
      testResult,
      pendingApprovals,
      forbiddenFilesChanged,
    });
    return this.apply(task, repoPath, outcome, changedFiles, testResult);
  }

  /**
   * Same decision for a runtime: container task, from the outer side's
   * VerificationReport instead of the worktree. The worker's own claims
   * about tests are not used.
   */
  async applyContainerResult(
    input: CompletionInput & { report: VerificationReport; unresolvedFindings?: string[] },
  ): Promise<Task> {
    const { task, repoPath, stopReason, report } = input;
    const pendingApprovals = this.approvals.countPending(task.id);
    let outcome: CompletionOutcome;
    let changedFiles: string[] = [];
    let testResult: { passed: boolean } | null = null;
    if (report.kind === "verified") {
      changedFiles = report.changedFiles;
      testResult = report.test ? { passed: report.test.passed } : null;
      outcome = evaluateCompletion({
        stopReason,
        testResult,
        pendingApprovals,
        forbiddenFilesChanged: report.forbiddenFilesChanged,
      });
    } else {
      outcome = evaluateCompletion({ stopReason, testResult: null, pendingApprovals, forbiddenFilesChanged: [] });
      if (outcome.status === "DONE" && report.kind === "uncommitted") {
        outcome = { status: "FAILED", reason: `uncommitted changes left in the container: ${report.files.join(", ")}` };
      } else if (outcome.status === "DONE" && report.kind === "rejected") {
        outcome = { status: "FAILED", reason: `result rejected: ${report.reason}` };
      }
    }
    // Lets the summary name the cause when the retries didn't fix it.
    const testTail =
      report.kind === "verified" && report.test && !report.test.passed ? report.test.outputTail.slice(-1500) : null;
    const findings = input.unresolvedFindings ?? [];
    const details =
      [
        ...(testTail ? ["テスト出力の末尾:", testTail] : []),
        ...(findings.length ? ["レビューで残った指摘（未対応）:", ...findings.map((f) => `- ${f}`)] : []),
      ].join("\n") || undefined;

    const publish = input.repositoryConfig.publish;
    if (
      outcome.status === "DONE" &&
      report.kind === "verified" &&
      report.commitCount > 0 &&
      publish.mode === "propose_pr" &&
      this.outbound &&
      task.branchName
    ) {
      return this.proposePullRequest(task, repoPath, input.repositoryConfig, report, findings, details);
    }
    return this.apply(task, repoPath, outcome, changedFiles, testResult, details);
  }

  /**
   * Verified commits are ready: summarise, prepare the push and PR, and
   * wait for the user's approval. Nothing leaves the machine here.
   */
  private async proposePullRequest(
    task: Task,
    repoPath: string,
    config: RepositoryConfig,
    report: Extract<VerificationReport, { kind: "verified" }>,
    unresolvedFindings: string[],
    details: string | undefined,
  ): Promise<Task> {
    const outbound = this.outbound;
    const branch = task.branchName;
    if (!outbound || !branch) throw new Error("proposePullRequest needs outbound and a branch");
    this.taskService.transition(task.id, "TESTING", { actor: "system", reason: "agent turn ended" });
    this.taskService.transition(task.id, "REVIEWING", { actor: "system", reason: "verified by Keitra" });
    const testResult = report.test ? { passed: report.test.passed } : null;
    const summary = await this.recordSummary(task, repoPath, report.changedFiles, testResult, { status: "DONE" }, details);

    const action = outbound.propose(task.id, "create_pr", {
      remote: config.publish.remote,
      sourceRef: report.ref,
      headCommit: report.headCommit,
      branch,
      base: config.base_branch,
      title: task.title.slice(0, 256),
      body: pullRequestBody(summary, report, unresolvedFindings),
      draft: config.publish.draft,
    });
    this.messageService.send(
      {
        taskId: task.id,
        role: "secretary",
        content: [
          `検証済みのコミット${report.commitCount}件を ${config.publish.remote}/${branch} にpushし、${config.base_branch} への${config.publish.draft ? "下書き" : ""}PRを作る準備ができました。`,
          `承認するまで外には何も出ません。承認: \`keitra outbound:approve ${action.id}\` / 見送り: \`keitra outbound:deny ${action.id}\``,
        ].join("\n"),
      },
      "secretary",
    );
    const updated = this.taskService.transition(task.id, "WAITING_USER", {
      actor: "system",
      reason: "push/PR waits for approval",
      waitingKind: "approval",
    });
    this.notifier.notify("Keitra: approval needed", `"${task.title}": push and PR are ready for your OK.`);
    this.events.append({
      event: "NOTIFICATION_SENT",
      taskId: task.id,
      actor: "system",
      data: { reason: "approval" },
    });
    return updated;
  }

  private async apply(
    task: Task,
    repoPath: string,
    outcome: CompletionOutcome,
    changedFiles: string[],
    testResult: { passed: boolean } | null,
    details?: string,
  ): Promise<Task> {
    if (outcome.status === "WAITING_USER") {
      // ApprovalService already transitions to WAITING_USER when it first
      // detects a pending approval; nothing further to do here.
      return this.taskService.get(task.id);
    }

    this.taskService.transition(task.id, "TESTING", { actor: "system", reason: "agent turn ended" });

    let updated: Task;
    if (outcome.status === "FAILED") {
      updated = this.taskService.transition(task.id, "FAILED", {
        actor: "system",
        reason: outcome.reason,
      });
    } else {
      this.taskService.transition(task.id, "REVIEWING", {
        actor: "system",
        reason: "no issues found",
      });
      updated = this.taskService.transition(task.id, "DONE", {
        actor: "system",
        reason: "completion checks passed",
      });
    }

    await this.recordSummary(updated, repoPath, changedFiles, testResult, outcome, details);
    this.notify(updated, outcome);
    return updated;
  }

  private async recordSummary(
    task: Task,
    repoPath: string,
    changedFiles: string[],
    testResult: { passed: boolean } | null,
    outcome: { status: "DONE" } | { status: "FAILED"; reason: string },
    details?: string,
  ): Promise<string> {
    const secretary = new Secretary(this.secretaryAdapterFactory(), this.secretarySkillPath);
    const context = [
      `タスク: ${task.title}`,
      `結果: ${outcome.status}${outcome.status === "FAILED" ? ` (${outcome.reason})` : ""}`,
      `変更ファイル: ${changedFiles.length ? changedFiles.join(", ") : "(なし)"}`,
      `テスト結果: ${testResult ? (testResult.passed ? "成功" : "失敗") : "(test_command未設定)"}`,
      ...(details ? [details] : []),
    ].join("\n");

    const summary = await secretary.summarize(context, { cwd: repoPath });
    this.messageService.send({ taskId: task.id, role: "secretary", content: summary }, "secretary");
    this.events.append({
      event: "COMPLETION_SUMMARY_CREATED",
      taskId: task.id,
      actor: "secretary",
      data: { status: outcome.status },
    });
    return summary;
  }

  private notify(task: Task, outcome: { status: "DONE" } | { status: "FAILED"; reason: string }): void {
    const title = outcome.status === "DONE" ? "Keitra: task done" : "Keitra: task failed";
    const message =
      outcome.status === "DONE" ? `"${task.title}" completed successfully.` : `"${task.title}": ${outcome.reason}`;
    this.notifier.notify(title, message);
    this.events.append({
      event: "NOTIFICATION_SENT",
      taskId: task.id,
      actor: "system",
      data: { reason: outcome.status.toLowerCase() },
    });
  }
}

/** The PR body: the secretary's summary plus what Keitra itself checked. */
export function pullRequestBody(
  summary: string,
  report: Extract<VerificationReport, { kind: "verified" }>,
  unresolvedFindings: string[],
): string {
  const lines = [
    summary.trim(),
    "",
    "## Keitraによる検証",
    `- コミット: ${report.commitCount}件（${report.baseCommit.slice(0, 7)}..${report.headCommit.slice(0, 7)}）`,
    `- 変更ファイル: ${report.changedFiles.length}件`,
    `- テスト: ${report.test ? `${report.test.passed ? "成功" : "失敗"}（\`${report.test.command}\`、ネットワークなしのコンテナで実行）` : "test_command未設定"}`,
  ];
  if (unresolvedFindings.length) {
    lines.push("", "## レビューで残った指摘", ...unresolvedFindings.map((f) => `- ${f}`));
  }
  lines.push("", "🤖 Generated with Keitra");
  return lines.join("\n").slice(0, 65_000);
}
