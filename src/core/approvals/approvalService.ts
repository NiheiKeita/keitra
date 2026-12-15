import type { ApprovalRepository, Approval } from "../db/repositories/approvalRepository.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import type { TaskService } from "../tasks/taskService.js";
import type { Notifier } from "../notify/notifier.js";
import type { PermissionDecision, PermissionRequest } from "../agent/agentAdapter.js";
import {
  decideApproval,
  pickAllowOption,
  pickRejectOption,
  DEFAULT_AUTO_APPROVE_PATTERNS,
} from "./approvalPolicy.js";
import { checkCommandDenylist, DEFAULT_COMMAND_DENYLIST } from "../security/commandDenylist.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ApprovalServiceOptions {
  autoApprovePatterns?: readonly string[];
  commandDenylist?: readonly string[];
  pollIntervalMs?: number;
  timeoutMs?: number;
}

/**
 * Turns ACP `session/request_permission` calls into either an instant
 * auto-approval (safe, known commands) or a real pause: the task moves to
 * WAITING_USER, a notification fires, and this call blocks (polling the
 * `approvals` table) until a human resolves it via `approval:grant`/`deny`
 * (run from another `keitra` invocation) or the timeout elapses.
 */
export class ApprovalService {
  private readonly autoApprovePatterns: readonly string[];
  private readonly commandDenylist: readonly string[];
  private readonly pollIntervalMs: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly approvals: ApprovalRepository,
    private readonly events: EventRepository,
    private readonly taskService: TaskService,
    private readonly notifier: Notifier,
    options: ApprovalServiceOptions = {},
  ) {
    this.autoApprovePatterns = options.autoApprovePatterns ?? DEFAULT_AUTO_APPROVE_PATTERNS;
    this.commandDenylist = options.commandDenylist ?? DEFAULT_COMMAND_DENYLIST;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
  }

  async handle(
    taskId: string,
    request: PermissionRequest,
    opts: { runtime?: "host" | "container" } = {},
  ): Promise<PermissionDecision> {
    const command = request.toolCall?.rawInput?.command;
    if (command) {
      const denylistMatch = checkCommandDenylist(command, this.commandDenylist);
      if (denylistMatch.blocked) {
        const approval = this.approvals.create(taskId, request as Record<string, unknown>);
        this.approvals.decide(approval.id, "denied");
        this.events.append({
          event: "APPROVAL_DENIED",
          taskId,
          actor: "policy",
          data: { approvalId: approval.id, reason: denylistMatch.reason, hardBlock: true },
        });
        // A hard-blocked command is never presented to the user at all —
        // there is nothing to approve, so no WAITING_USER/notification.
        return this.toDecision(request, pickRejectOption(request));
      }
    }

    const decision = decideApproval(request, this.autoApprovePatterns, opts);
    const approval = this.approvals.create(taskId, request as Record<string, unknown>);
    this.events.append({
      event: "APPROVAL_REQUESTED",
      taskId,
      actor: "policy",
      data: {
        approvalId: approval.id,
        title: request.toolCall?.title,
        auto: decision === "auto_approve",
        runtime: opts.runtime ?? "host",
      },
    });

    if (decision === "auto_approve") {
      this.approvals.decide(approval.id, "granted");
      this.events.append({
        event: "APPROVAL_GRANTED",
        taskId,
        actor: "policy",
        data: { approvalId: approval.id, auto: true },
      });
      return this.toDecision(request, pickAllowOption(request));
    }

    this.taskService.transition(taskId, "WAITING_USER", {
      actor: "policy",
      waitingKind: "approval",
      reason: `approval required: ${request.toolCall?.title ?? "tool call"}`,
    });
    this.notifier.notify(
      "Keitra: approval needed",
      `Task ${taskId} needs your approval: ${request.toolCall?.title ?? "a tool call"}`,
    );
    this.events.append({
      event: "NOTIFICATION_SENT",
      taskId,
      actor: "policy",
      data: { reason: "approval_needed", approvalId: approval.id },
    });

    const resolved = await this.waitForDecision(approval.id);
    if (resolved === "granted") {
      this.taskService.transition(taskId, "WORKING", { actor: "policy", reason: "approval granted" });
      return this.toDecision(request, pickAllowOption(request));
    }
    this.taskService.transition(taskId, "WORKING", {
      actor: "policy",
      reason: resolved === "denied" ? "approval denied, resuming" : "approval timed out, denied by default",
    });
    return this.toDecision(request, pickRejectOption(request));
  }

  private async waitForDecision(approvalId: number): Promise<"granted" | "denied" | "timeout"> {
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const current = this.approvals.getById(approvalId);
      if (current.status !== "pending") return current.status;
      await sleep(this.pollIntervalMs);
    }
    this.approvals.decide(approvalId, "denied");
    const taskId = this.approvals.getById(approvalId).taskId;
    this.events.append({
      event: "APPROVAL_DENIED",
      taskId,
      actor: "policy",
      data: { approvalId, reason: "timeout" },
    });
    return "timeout";
  }

  private toDecision(
    request: PermissionRequest,
    option: { optionId: string } | null,
  ): PermissionDecision {
    return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
  }

  grant(approvalId: number): Approval {
    return this.approvals.decide(approvalId, "granted");
  }

  deny(approvalId: number): Approval {
    return this.approvals.decide(approvalId, "denied");
  }

  listPending(taskId: string): Approval[] {
    return this.approvals.listPending(taskId);
  }
}
