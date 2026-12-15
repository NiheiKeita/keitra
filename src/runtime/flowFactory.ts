import { join } from "node:path";
import type { KeitraCore } from "../core/keitraCore.js";
import { ClaudeCodeAdapter } from "../core/agent/adapters/claudeCodeAdapter.js";
import { CodexAdapter } from "../core/agent/adapters/codexAdapter.js";
import { SecretaryFlow, type ContainerModeDeps } from "../core/secretary/secretaryFlow.js";
import { ApprovalService } from "../core/approvals/approvalService.js";
import { TaskCompletionCoordinator } from "../core/completion/taskCompletionCoordinator.js";
import { MacNotifier } from "../core/notify/macNotifier.js";
import type { Notifier } from "../core/notify/notifier.js";
import { selectAuthEnv } from "../core/container/containerEnv.js";
import { agentCommandInContainer } from "../core/container/containerAgent.js";
import { resolveReviewers } from "../core/review/reviewerRegistry.js";

export type WorkerAgent = "claude-code" | "codex";

/** Working agents for `runtime: container` repositories run via `docker exec` in the task container. */
export function containerModeFor(core: KeitraCore, agent: WorkerAgent = "claude-code"): ContainerModeDeps {
  return {
    coordinator: core.taskContainers,
    verifier: core.containerVerifier,
    reviewService: core.reviewService,
    resolveReviewers: (names) =>
      resolveReviewers(names, core.config, {
        "claude-code": () => new ClaudeCodeAdapter({ logsDir: core.paths.logsDir }),
        codex: () => new CodexAdapter(),
      }),
    workerAdapterFactory: (containerName: string) => {
      const { command, args } = agentCommandInContainer(
        agent,
        containerName,
        selectAuthEnv(core.config.container.auth_env),
      );
      return agent === "codex"
        ? new CodexAdapter({ command, args })
        : new ClaudeCodeAdapter({ logsDir: core.paths.logsDir, command, args });
    },
  };
}

/** The SecretaryFlow every runner (task:run, queue:process, keitrad) uses. */
export function buildSecretaryFlow(
  core: KeitraCore,
  opts: { skillsDir: string; agent?: WorkerAgent; notifier?: Notifier },
): SecretaryFlow {
  const agent = opts.agent ?? "claude-code";
  const secretarySkillPath = join(opts.skillsDir, "secretary", "secretary.md");
  const notifier = opts.notifier ?? new MacNotifier();
  const approvalService = new ApprovalService(core.approvals, core.events, core.taskService, notifier);
  const completionCoordinator = new TaskCompletionCoordinator(
    core.taskService,
    core.messageService,
    core.events,
    core.approvals,
    core.commands,
    notifier,
    () => new ClaudeCodeAdapter({ logsDir: core.paths.logsDir }),
    secretarySkillPath,
  );
  completionCoordinator.setOutbound(core.outbound);
  return new SecretaryFlow(
    core.taskService,
    core.taskWorktrees,
    core.messageService,
    core.events,
    core.sessions,
    () => new ClaudeCodeAdapter({ logsDir: core.paths.logsDir }),
    () => (agent === "codex" ? new CodexAdapter() : new ClaudeCodeAdapter({ logsDir: core.paths.logsDir })),
    secretarySkillPath,
    approvalService,
    completionCoordinator,
    core.concurrencyGate,
    containerModeFor(core, agent),
  );
}

/**
 * Runs a saved task to the end of its turn. If anything throws before the
 * task settles, the task is marked FAILED rather than left mid-way.
 */
export async function runSavedTask(
  core: KeitraCore,
  flow: SecretaryFlow,
  taskId: string,
  opts: { request?: string; repoPath: string; reviewers?: string[]; onAgentText?: (chunk: string) => void },
): Promise<{ status: string; queuedReason?: string }> {
  const task = core.taskService.get(taskId);
  const request =
    opts.request ??
    core.messageService.history(taskId).find((message) => message.role === "user")?.content ??
    (task.description || task.title);
  try {
    const result = await flow.runSavedTaskDirect(taskId, request, {
      repoPath: opts.repoPath,
      repositoryId: task.repositoryId,
      onAgentText: opts.onAgentText,
      reviewers: opts.reviewers,
    });
    if ("queued" in result) return { status: "PREPARING", queuedReason: result.reason };
    return { status: result.task.status };
  } catch (err) {
    failTask(core, taskId, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/** Best-effort move to FAILED from wherever the task stopped. */
export function failTask(core: KeitraCore, taskId: string, reason: string): void {
  try {
    const current = core.taskService.get(taskId);
    if (current.status === "QUEUED") {
      core.taskService.transition(taskId, "ANALYZING", { actor: "system", reason: "run failed before planning completed" });
    }
    core.taskService.transition(taskId, "FAILED", { actor: "system", reason });
  } catch {
    // Keep the original failure visible if the task could not transition.
  }
}
