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
    return this.apply(task, repoPath, outcome, changedFiles, testResult, details);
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
  ): Promise<void> {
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
