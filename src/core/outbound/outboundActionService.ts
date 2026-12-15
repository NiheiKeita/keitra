import { createHash } from "node:crypto";
import { z } from "zod";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import type {
  OutboundActionRecord,
  OutboundActionRepository,
  OutboundKind,
} from "../db/repositories/outboundActionRepository.js";
import type { TaskService } from "../tasks/taskService.js";
import type { MessageService } from "../tasks/messageService.js";
import { PublisherSetupError, type GitHubPublisher } from "./githubPublisher.js";

export const CreatePrPayloadSchema = z
  .object({
    remote: z.string().min(1),
    /** Verified commits on the host: refs/keitra/incoming/<task>. */
    sourceRef: z.string().regex(/^refs\/keitra\/incoming\/[A-Za-z0-9._-]+$/),
    /** The exact commit the user approves; the push is refused if the ref moved. */
    headCommit: z.string().regex(/^[0-9a-f]{40,64}$/),
    branch: z.string().min(1),
    base: z.string().min(1),
    title: z.string().min(1).max(256),
    body: z.string().max(65_000),
    draft: z.boolean(),
  })
  .strict();

export type CreatePrPayload = z.infer<typeof CreatePrPayloadSchema>;

const PAYLOAD_SCHEMAS: Record<OutboundKind, z.ZodType> = {
  create_pr: CreatePrPayloadSchema,
};

export class OutboundActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboundActionError";
  }
}

function hashPayload(payloadJson: string): string {
  return createHash("sha256").update(payloadJson).digest("hex");
}

export type ExecuteResult =
  | { status: "executed"; url: string }
  | { status: "needs_setup"; message: string }
  | { status: "failed"; message: string };

/**
 * Pushes and PRs go through here. The secretary can only propose; approval
 * is recorded only by approve(), which only the CLI and TUI call on the
 * user's command. Nothing an agent writes can approve anything.
 */
export class OutboundActionService {
  constructor(
    private readonly actions: OutboundActionRepository,
    private readonly events: EventRepository,
    private readonly taskService: TaskService,
    private readonly messages: MessageService,
    private readonly publisherFor: (taskId: string) => GitHubPublisher,
  ) {}

  propose(taskId: string, kind: OutboundKind, payload: unknown, proposedBy = "secretary"): OutboundActionRecord {
    const parsed = PAYLOAD_SCHEMAS[kind].parse(payload);
    const payloadJson = JSON.stringify(parsed);
    const record = this.actions.create({
      taskId,
      kind,
      payloadJson,
      payloadHash: hashPayload(payloadJson),
      proposedBy,
    });
    this.events.append({
      event: "OUTBOUND_ACTION_PROPOSED",
      taskId,
      actor: proposedBy,
      target: String(record.id),
      data: { kind },
    });
    return record;
  }

  get(id: number): OutboundActionRecord {
    return this.actions.getById(id);
  }

  listByTask(taskId: string): OutboundActionRecord[] {
    return this.actions.listByTask(taskId);
  }

  /** Proposals the user can still decide on (their task is waiting for it). */
  listPending(): OutboundActionRecord[] {
    return this.actions
      .listByStatus("proposed")
      .filter((action) => this.taskService.get(action.taskId).status === "WAITING_USER");
  }

  /** Records the user's approval of exactly the payload stored now. */
  approve(id: number, user: string): OutboundActionRecord {
    const record = this.actions.getById(id);
    if (record.status !== "proposed") {
      throw new OutboundActionError(`action ${id} is ${record.status}, not waiting for approval`);
    }
    const task = this.taskService.get(record.taskId);
    if (task.status !== "WAITING_USER") {
      throw new OutboundActionError(`task ${task.id} is ${task.status}; this proposal is no longer current`);
    }
    if (!this.actions.decide(id, "proposed", "approved", user, hashPayload(record.payloadJson))) {
      throw new OutboundActionError(`action ${id} was decided by someone else just now`);
    }
    this.events.append({
      event: "OUTBOUND_ACTION_APPROVED",
      taskId: record.taskId,
      actor: user,
      target: String(id),
      data: { kind: record.kind },
    });
    return this.actions.getById(id);
  }

  /** Declines the action. The verified result stays available locally (task:diff / task:checkout). */
  deny(id: number, user: string, reason?: string): OutboundActionRecord {
    const record = this.actions.getById(id);
    if (record.status !== "proposed" && record.status !== "approved") {
      throw new OutboundActionError(`action ${id} is ${record.status} and can't be declined`);
    }
    if (!this.actions.decide(id, record.status, "denied", user, null)) {
      throw new OutboundActionError(`action ${id} was decided by someone else just now`);
    }
    this.events.append({
      event: "OUTBOUND_ACTION_DENIED",
      taskId: record.taskId,
      actor: user,
      target: String(id),
      data: { kind: record.kind, reason },
    });
    const task = this.taskService.get(record.taskId);
    if (task.status === "WAITING_USER") {
      this.taskService.transition(task.id, "DONE", {
        actor: user,
        reason: "push/PR declined; the result stays local",
      });
    }
    return this.actions.getById(id);
  }

  /** Runs an approved action. Refuses if anything differs from what was approved. */
  async execute(id: number): Promise<ExecuteResult> {
    const record = this.actions.getById(id);
    if (record.status !== "approved") {
      throw new OutboundActionError(`action ${id} is ${record.status}; only approved actions run`);
    }
    if (!this.actions.setStatus(id, "approved", "executing")) {
      throw new OutboundActionError(`action ${id} is already running`);
    }
    const task = this.taskService.get(record.taskId);
    if (task.status === "WAITING_USER") {
      this.taskService.transition(task.id, "PUBLISHING", { actor: "system", reason: "publishing approved action" });
    }
    const claimed = this.actions.getById(id);
    if (!record.approvedHash || hashPayload(record.payloadJson) !== record.approvedHash) {
      return this.fail(claimed, "the action changed after it was approved");
    }
    const payload = CreatePrPayloadSchema.safeParse(JSON.parse(record.payloadJson));
    if (!payload.success) {
      return this.fail(claimed, `invalid payload: ${payload.error.message}`);
    }

    const publisher = this.publisherFor(record.taskId);
    try {
      const head = await publisher.resolveRef(payload.data.sourceRef);
      if (head !== payload.data.headCommit) {
        throw new OutboundActionError(`${payload.data.sourceRef} moved since approval (${head})`);
      }
      await publisher.push({ remote: payload.data.remote, sourceRef: payload.data.sourceRef, branch: payload.data.branch });
      const url = await publisher.createPullRequest({
        base: payload.data.base,
        head: payload.data.branch,
        title: payload.data.title,
        body: payload.data.body,
        draft: payload.data.draft,
      });
      this.actions.finish(id, "executing", "executed", { url });
      this.events.append({
        event: "OUTBOUND_ACTION_EXECUTED",
        taskId: record.taskId,
        actor: "system",
        target: String(id),
        data: { kind: record.kind, url },
      });
      this.messages.send({ taskId: record.taskId, role: "secretary", content: `PRを作成しました: ${url}` }, "secretary");
      this.finishTask(record.taskId, "DONE", "pull request created");
      return { status: "executed", url };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof PublisherSetupError) {
        // Fixable by the user (e.g. `gh auth login`); the approval stands and can be run again.
        this.actions.setStatus(id, "executing", "approved");
        this.events.append({
          event: "OUTBOUND_ACTION_FAILED",
          taskId: record.taskId,
          actor: "system",
          target: String(id),
          data: { kind: record.kind, error: message, retriable: true },
        });
        this.messages.send(
          {
            taskId: record.taskId,
            role: "secretary",
            content: `PRを作れませんでした: ${message}\n直したら \`keitra outbound:approve ${id}\` でもう一度実行できます。`,
          },
          "secretary",
        );
        this.finishTask(record.taskId, "WAITING_USER", "publishing needs setup", "input");
        return { status: "needs_setup", message };
      }
      return this.fail(this.actions.getById(id), message);
    }
  }

  private fail(record: OutboundActionRecord, message: string): ExecuteResult {
    this.actions.finish(record.id, record.status, "failed", { error: message });
    this.events.append({
      event: "OUTBOUND_ACTION_FAILED",
      taskId: record.taskId,
      actor: "system",
      target: String(record.id),
      data: { kind: record.kind, error: message, retriable: false },
    });
    this.messages.send({ taskId: record.taskId, role: "secretary", content: `PRを作れませんでした: ${message}` }, "secretary");
    this.finishTask(record.taskId, "FAILED", message);
    return { status: "failed", message };
  }

  private finishTask(
    taskId: string,
    to: "DONE" | "FAILED" | "WAITING_USER",
    reason: string,
    waitingKind?: "input",
  ): void {
    const task = this.taskService.get(taskId);
    if (task.status !== "PUBLISHING") return;
    this.taskService.transition(taskId, to, { actor: "system", reason, waitingKind });
  }
}
