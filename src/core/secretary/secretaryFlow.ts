import type { AgentAdapter } from "../agent/agentAdapter.js";
import type { Task } from "../domain/task.js";
import type { TaskService } from "../tasks/taskService.js";
import type { MessageService } from "../tasks/messageService.js";
import type { TaskWorktreeCoordinator } from "../git/taskWorktreeCoordinator.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import type { SessionRepository } from "../db/repositories/sessionRepository.js";
import { Secretary, type SecretaryPlanResult } from "./secretary.js";

export interface AskResult {
  task: Task;
  plan: SecretaryPlanResult;
  agentStopReason: string;
}

export interface AskOptions {
  repoPath: string;
  repositoryId: string;
  /** Called with each streamed chunk of the working agent's response, for live output. */
  onAgentText?: (chunk: string) => void;
}

/**
 * The end-to-end flow behind `keitra ask`: the secretary plans the task,
 * the plan is persisted (task + worktree + skills + SECRETARY_PLAN_CREATED
 * event), the task is advanced to WORKING, and the working agent is started
 * with the plan's description as its first prompt.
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
  ) {}

  async ask(userRequest: string, opts: AskOptions): Promise<AskResult> {
    const secretary = new Secretary(this.secretaryAdapterFactory(), this.secretarySkillPath);
    const plan = await secretary.plan(userRequest, { cwd: opts.repoPath });

    const task = await this.taskWorktrees.createTaskWithWorktree(
      {
        repositoryId: opts.repositoryId,
        title: plan.plan.title,
        description: plan.plan.description,
        priority: plan.plan.priority,
        repoPath: opts.repoPath,
        explicitSkills: plan.plan.skills,
      },
      "secretary",
    );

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

    this.taskService.transition(task.id, "ANALYZING", {
      actor: "secretary",
      reason: "secretary produced a plan",
    });
    this.taskService.transition(task.id, "PREPARING", {
      actor: "secretary",
      reason: "worktree and skills ready",
    });
    this.taskService.transition(task.id, "WORKING", {
      actor: "secretary",
      reason: "launching working agent",
    });

    const worker = this.workerAdapterFactory();
    // MVP permission policy: auto-approve everything, since the worker only
    // ever touches its own isolated worktree. A real approval queue (with
    // WAITING_USER + notifications for risky operations) is Phase 7's job;
    // without *some* handler here, tool calls needing approval are silently
    // denied by ClaudeCodeAdapter's default (no handler registered ->
    // `{ outcome: "cancelled" }`) and the agent stalls immediately —
    // reproduced against the real bridge when an MCP tool call needed
    // approval and got auto-rejected.
    worker.onPermissionRequest(async (req) => {
      const first = req.options[0];
      return first ? { outcome: "selected", optionId: first.optionId } : { outcome: "cancelled" };
    });
    const caps = await worker.initialize();
    const { sessionId } = await worker.newSession({ cwd: task.worktreePath! });
    const session = this.sessions.create({ taskId: task.id, agent: "claude-code" });
    this.events.append({
      event: "AGENT_SESSION_STARTED",
      taskId: task.id,
      actor: caps.agentName,
      target: sessionId,
      data: {},
    });

    let agentResponse = "";
    worker.onUpdate(sessionId, (update) => {
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = (update as { content?: { text?: string } }).content;
        const text = content?.text ?? "";
        agentResponse += text;
        opts.onAgentText?.(text);
      }
    });

    this.messageService.send(
      { taskId: task.id, sessionId: session.id, role: "secretary", content: plan.plan.description },
      "secretary",
    );

    let stopReason: string;
    try {
      const promptResult = await worker.prompt(sessionId, plan.plan.description || userRequest);
      stopReason = promptResult.stopReason;
    } finally {
      this.messageService.send(
        { taskId: task.id, sessionId: session.id, role: "agent", content: agentResponse },
        "claude-code",
      );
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

    return { task: this.taskService.get(task.id), plan, agentStopReason: stopReason };
  }
}
