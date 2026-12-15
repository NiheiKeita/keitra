import { z } from "zod";
import type { KeitraCore } from "../keitraCore.js";
import type { Task } from "../domain/task.js";
import { canTransition } from "../domain/status.js";
import { loadRepositoryConfig } from "../config/repositoryConfig.js";
import { hasIncomingResult, incomingDiff, incomingRefFor } from "../container/incomingResult.js";
import type { CalendarService } from "../calendar/calendarService.js";
import { dateTimeLabel } from "../calendar/timeZone.js";

/** Starts a saved task's run somewhere else (keitrad); the tools never run agents themselves. */
export interface TaskLauncher {
  run(taskId: string, request: string, repoPath: string): Promise<{ ok: boolean; message: string }>;
}

export interface SecretaryTool {
  name: string;
  description: string;
  /** JSON Schema for MCP's tools/list. */
  inputSchema: Record<string, unknown>;
  call(args: unknown): Promise<string>;
}

export class SecretaryToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretaryToolError";
  }
}

/** Every tool the secretary has; its chat session may call these and nothing else. */
export const SECRETARY_TOOL_NAMES = [
  "keitra_list_tasks",
  "keitra_status_overview",
  "keitra_upcoming_events",
  "keitra_get_task",
  "keitra_create_task",
  "keitra_send_followup",
  "keitra_get_diff",
  "keitra_get_verification",
  "keitra_ask_user",
  "keitra_report",
  "keitra_propose_outbound",
] as const;

const MAX_DIFF_CHARS = 60_000;
const PRIORITIES = ["low", "normal", "high", "urgent"] as const;

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

/**
 * What the secretary can do, and nothing more. Every tool only reads the
 * DB/git or calls the same services the CLI uses; anything that leaves the
 * machine stops at a proposal. There is deliberately no tool that approves,
 * denies or executes an outbound action, edits files or runs commands.
 */
export function secretaryTools(core: KeitraCore, launcher: TaskLauncher, calendar?: CalendarService): SecretaryTool[] {
  const taskById = (id: string): Task => {
    try {
      return core.taskService.get(id);
    } catch {
      throw new SecretaryToolError(`no task with id ${id}`);
    }
  };
  const repoPathOf = (task: Task): string => core.repositories.getById(task.repositoryId).path;
  const latestVerification = (taskId: string): Record<string, unknown> | null => {
    const events = core.events.listRecentByTaskId(taskId, 200);
    return [...events].reverse().find((e) => e.event === "VERIFICATION_RESULT")?.data ?? null;
  };
  const note = (content: string, taskId?: string): void => {
    core.secretaryMessages.append({ role: "system", content, taskId });
  };

  const tools: Array<{ name: string; description: string; schema: z.ZodObject; run: (args: never) => Promise<string> | string }> = [
    {
      name: "keitra_list_tasks",
      description: "List tasks (id, title, status, why it waits) and the registered repositories.",
      schema: z.object({ include_done: z.boolean().optional() }).strict(),
      run: (args: { include_done?: boolean }) =>
        json({
          repositories: core.repositories.list().map((r) => ({ name: r.name, path: r.path })),
          tasks: core.taskService
            .list()
            .filter((t) => args.include_done || (t.status !== "DONE" && t.status !== "CANCELLED"))
            .map((t) => ({ id: t.id, title: t.title, status: t.status, waiting: t.waitingKind, priority: t.priority })),
        }),
    },
    {
      name: "keitra_status_overview",
      description:
        "Everything in flight at once, for \"how is it going?\": every open task with its status, what it waits on, " +
        "its latest step and worker message, the last test result and open push/PR proposals, plus tasks that " +
        "finished or failed in the last 24 hours and the next few calendar events.",
      schema: z.object({}).strict(),
      run: async () => {
        const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
        const repoNames = new Map(core.repositories.list().map((r) => [r.id, r.name]));
        const tasks = core.taskService
          .list()
          .filter(
            (t) =>
              (t.status !== "DONE" && t.status !== "CANCELLED" && t.status !== "FAILED") ||
              Date.parse(t.updatedAt) >= dayAgo,
          )
          .map((t) => {
            const lastEvent = core.events.listRecentByTaskId(t.id, 1)[0];
            const lastWorker = [...core.messageService.history(t.id)].reverse().find((m) => m.role === "agent");
            const verification = latestVerification(t.id);
            return {
              id: t.id,
              title: t.title,
              repository: repoNames.get(t.repositoryId),
              status: t.status,
              waiting: t.waitingKind,
              updated_at: t.updatedAt,
              latest_step: lastEvent ? { event: lastEvent.event, at: lastEvent.timestamp } : null,
              latest_worker_message: lastWorker ? lastWorker.content.slice(-600) : null,
              tests_passed: verification ? verification.testPassed ?? null : null,
              open_proposals: core.outbound
                .listByTask(t.id)
                .filter((a) => a.status === "proposed" || a.status === "approved" || a.status === "executing")
                .map((a) => ({ id: a.id, status: a.status })),
            };
          });
        let calendarEvents: unknown = "no calendar configured";
        if (calendar?.configured) {
          const now = new Date();
          const { events, errors } = await calendar.upcoming(now, new Date(now.getTime() + 12 * 60 * 60 * 1000));
          calendarEvents = {
            next: events.slice(0, 5).map((e) => ({ title: e.title, when: dateTimeLabel(e.start, calendar.timeZone), all_day: e.allDay })),
            unreadable_sources: errors.map((e) => e.source),
          };
        }
        return json({
          now: new Date().toISOString(),
          counts: {
            open: tasks.filter((t) => !["DONE", "FAILED", "CANCELLED"].includes(t.status)).length,
            waiting_for_user: tasks.filter((t) => t.status === "WAITING_USER").length,
            queued: tasks.filter((t) => t.status === "QUEUED" || t.status === "PREPARING").length,
          },
          tasks,
          calendar: calendarEvents,
        });
      },
    },
    {
      name: "keitra_upcoming_events",
      description:
        "The user's calendar events from now until `hours` ahead (default 24, max 168), with start and end in the user's time zone.",
      schema: z.object({ hours: z.number().int().min(1).max(168).optional() }).strict(),
      run: async (args: { hours?: number }) => {
        if (!calendar?.configured) {
          return json({ configured: false, note: "No calendar is set up. The user can add one by running `keitra calendar:add outlook` (or google / icloud) in a terminal." });
        }
        const now = new Date();
        const { events, errors } = await calendar.upcoming(now, new Date(now.getTime() + (args.hours ?? 24) * 60 * 60 * 1000));
        return json({
          time_zone: calendar.timeZone,
          events: events.slice(0, 50).map((e) => ({
            title: e.title,
            start: dateTimeLabel(e.start, calendar.timeZone),
            end: dateTimeLabel(e.end, calendar.timeZone),
            all_day: e.allDay,
            location: e.location,
          })),
          unreadable_sources: errors.map((e) => ({ source: e.source, error: e.message })),
        });
      },
    },
    {
      name: "keitra_get_task",
      description: "One task: status, recent events and the latest messages.",
      schema: z.object({ task_id: z.string() }).strict(),
      run: (args: { task_id: string }) => {
        const task = taskById(args.task_id);
        return json({
          task,
          events: core.events.listRecentByTaskId(task.id, 15).map((e) => ({ at: e.timestamp, event: e.event, data: e.data })),
          messages: core.messageService
            .history(task.id)
            .slice(-6)
            .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) })),
          outbound: core.outbound.listByTask(task.id).map((a) => ({ id: a.id, status: a.status, result: a.result })),
        });
      },
    },
    {
      name: "keitra_create_task",
      description:
        "Create a task for a worker agent and start it. Use the user's own words for the description. " +
        "`repository` is a registered repository's name or path; needed when more than one is registered.",
      schema: z
        .object({
          title: z.string().min(1).max(120),
          description: z.string().min(1).max(8000),
          priority: z.enum(PRIORITIES).optional(),
          repository: z.string().optional(),
        })
        .strict(),
      run: async (args: { title: string; description: string; priority?: (typeof PRIORITIES)[number]; repository?: string }) => {
        const repos = core.repositories.list();
        const repo = args.repository
          ? repos.find((r) => r.name === args.repository || r.path === args.repository)
          : repos.length === 1
            ? repos[0]
            : undefined;
        if (!repo) {
          throw new SecretaryToolError(
            `say which repository: ${repos.map((r) => r.name).join(", ") || "(none registered; run keitra in the repository once)"}`,
          );
        }
        const task = core.taskService.create(
          { repositoryId: repo.id, title: args.title, description: args.description, priority: args.priority ?? "normal" },
          "secretary",
        );
        core.messageService.send({ taskId: task.id, role: "user", content: args.description }, "secretary");
        const started = await launcher.run(task.id, args.description, repo.path);
        return json({ task_id: task.id, started: started.ok, message: started.message });
      },
    },
    {
      name: "keitra_send_followup",
      description: "Send more instructions to a task's worker. Only for tasks that are not running right now.",
      schema: z.object({ task_id: z.string(), message: z.string().min(1).max(8000) }).strict(),
      run: async (args: { task_id: string; message: string }) => {
        const task = taskById(args.task_id);
        if (!["DONE", "FAILED", "QUEUED"].includes(task.status) && task.waitingKind !== "input") {
          throw new SecretaryToolError(`task is ${task.status}; wait until it stops before sending more`);
        }
        core.messageService.send({ taskId: task.id, role: "user", content: args.message }, "secretary");
        if (task.status === "DONE" || task.status === "FAILED") {
          core.taskService.reopen(task.id, { actor: "secretary", reason: "follow-up" });
        }
        const started = await launcher.run(task.id, args.message, repoPathOf(task));
        return json({ task_id: task.id, started: started.ok, message: started.message });
      },
    },
    {
      name: "keitra_get_diff",
      description: "The verified change of a container task, as a diff against where it started (read only).",
      schema: z.object({ task_id: z.string(), stat: z.boolean().optional() }).strict(),
      run: async (args: { task_id: string; stat?: boolean }) => {
        const task = taskById(args.task_id);
        const worker = core.containers.latestWorker(task.id);
        const repoPath = repoPathOf(task);
        if (!worker?.baseCommit || !(await hasIncomingResult(repoPath, task.id))) {
          return "このタスクにはまだ検証済みの結果がありません。";
        }
        const diff = await incomingDiff(repoPath, task.id, worker.baseCommit, { stat: args.stat });
        return diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n…(truncated)` : diff;
      },
    },
    {
      name: "keitra_get_verification",
      description: "The latest outer verification of a task: commits, changed files, test result.",
      schema: z.object({ task_id: z.string() }).strict(),
      run: (args: { task_id: string }) => {
        const task = taskById(args.task_id);
        return json(latestVerification(task.id) ?? { kind: "not_verified_yet" });
      },
    },
    {
      name: "keitra_ask_user",
      description: "Ask the user one question about a task. The task then waits for their answer.",
      schema: z.object({ task_id: z.string(), question: z.string().min(1).max(2000) }).strict(),
      run: (args: { task_id: string; question: string }) => {
        const task = taskById(args.task_id);
        core.messageService.send({ taskId: task.id, role: "secretary", content: args.question }, "secretary");
        if (canTransition(task.status, "WAITING_USER") && task.status !== "WAITING_USER") {
          core.taskService.transition(task.id, "WAITING_USER", {
            actor: "secretary",
            reason: "question for the user",
            waitingKind: "input",
          });
        }
        return "質問を出しました。";
      },
    },
    {
      name: "keitra_report",
      description: "Save your report on a task for the user (conclusion, what left the machine, what you couldn't check, one question).",
      schema: z.object({ task_id: z.string(), report: z.string().min(1).max(8000) }).strict(),
      run: (args: { task_id: string; report: string }) => {
        const task = taskById(args.task_id);
        core.messageService.send({ taskId: task.id, role: "secretary", content: args.report }, "secretary");
        if (task.status === "REVIEWING") {
          core.taskService.transition(task.id, "WAITING_USER", {
            actor: "secretary",
            reason: "report ready",
            waitingKind: "review",
          });
        }
        return "報告を保存しました。";
      },
    },
    {
      name: "keitra_propose_outbound",
      description:
        "Propose pushing a task's verified commits and opening a pull request. This only prepares it: " +
        "nothing is sent until the user approves it themselves in the CLI or TUI.",
      schema: z.object({ task_id: z.string(), title: z.string().max(256).optional(), summary: z.string().max(20_000).optional() }).strict(),
      run: (args: { task_id: string; title?: string; summary?: string }) => {
        const task = taskById(args.task_id);
        const open = core.outbound.listByTask(task.id).find((a) => ["proposed", "approved", "executing"].includes(a.status));
        if (open) throw new SecretaryToolError(`action ${open.id} is already ${open.status}`);
        const verification = latestVerification(task.id);
        if (verification?.kind !== "verified" || !task.branchName || typeof verification.headCommit !== "string") {
          throw new SecretaryToolError("this task has no verified commits to publish");
        }
        if (verification.testPassed === false) throw new SecretaryToolError("the task's tests failed in verification");
        if (Array.isArray(verification.forbiddenFilesChanged) && verification.forbiddenFilesChanged.length > 0) {
          throw new SecretaryToolError("the change touches files this repository forbids");
        }
        if (task.status !== "REVIEWING" && task.status !== "WAITING_USER") {
          throw new SecretaryToolError(`task is ${task.status}; a push/PR can only be proposed for a finished, unpublished result`);
        }
        const config = loadRepositoryConfig(repoPathOf(task));
        const files = Array.isArray(verification.changedFiles) ? verification.changedFiles.length : 0;
        const body = [
          (args.summary ?? task.title).trim(),
          "",
          "## Keitraによる検証",
          `- コミット: ${String(verification.commitCount)}件（${verification.headCommit.slice(0, 7)}）`,
          `- 変更ファイル: ${files}件`,
          `- テスト: ${verification.testPassed === true ? "成功" : verification.testPassed === false ? "失敗" : "test_command未設定"}`,
          "",
          "🤖 Generated with Keitra",
        ].join("\n");
        const action = core.outbound.propose(
          task.id,
          "create_pr",
          {
            remote: config.publish.remote,
            sourceRef: incomingRefFor(task.id),
            headCommit: verification.headCommit,
            branch: task.branchName,
            base: config.base_branch,
            title: (args.title ?? task.title).slice(0, 256),
            body,
            draft: config.publish.draft,
          },
          "secretary",
        );
        const current = core.taskService.get(task.id);
        if (canTransition(current.status, "WAITING_USER") && current.status !== "WAITING_USER") {
          core.taskService.transition(task.id, "WAITING_USER", {
            actor: "secretary",
            reason: "push/PR waits for approval",
            waitingKind: "approval",
          });
        }
        note(
          `PRの準備ができました。承認すると送ります（会話画面なら /approve ${action.id}、TUIなら a、コマンドなら keitra outbound:approve ${action.id}）。`,
          task.id,
        );
        return json({ action_id: action.id, status: action.status, note: "waiting for the user's own approval" });
      },
    },
  ];

  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.schema) as Record<string, unknown>,
    call: async (args: unknown) => {
      const parsed = tool.schema.safeParse(args ?? {});
      if (!parsed.success) throw new SecretaryToolError(`invalid arguments: ${parsed.error.message}`);
      return tool.run(parsed.data as never);
    },
  }));
}
