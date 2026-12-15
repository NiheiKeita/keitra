import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { KeitraCore } from "../core/keitraCore.js";
import type { Task } from "../core/domain/task.js";
import type { TaskStatus } from "../core/domain/status.js";
import type { Notifier } from "../core/notify/notifier.js";
import type { CalendarEvent } from "../core/calendar/calendarEvent.js";
import { clockTime } from "../core/calendar/timeZone.js";
import {
  DaemonRequestSchema,
  isProcessAlive,
  type DaemonPaths,
  type DaemonRequest,
  type DaemonResponse,
} from "./daemonClient.js";

/** How keitrad runs work; the CLI passes the real SecretaryFlow, tests a fake. */
export interface TaskExecutor {
  run(taskId: string, opts: { request?: string; repoPath: string; reviewers?: string[] }): Promise<unknown>;
  resume(taskId: string, repoPath: string): Promise<unknown>;
}

/** The secretary conversation keitrad hosts (SecretaryChat; a fake in tests). */
export interface ChatHost {
  send(content: string, opts?: { repoPath?: string }): { messageId: number; reply: Promise<string> };
  notify(content: string, taskId?: string): Promise<string>;
  stop(): Promise<void>;
}

/** Says which calendar events are coming up (CalendarReminder; a fake in tests). */
export interface ReminderSource {
  due(now: Date): Promise<CalendarEvent[]>;
  readonly timeZone: string;
}

const REMINDER_INTERVAL_MS = 60_000;

/** Status changes worth telling the user about. */
const NOTIFY_ON: ReadonlySet<string> = new Set(["DONE", "FAILED", "WAITING_USER"]);
const WAITING_LABEL: Record<string, string> = { input: "あなたの返事待ち", review: "確認待ち", approval: "承認待ち" };

export class DaemonAlreadyRunningError extends Error {
  constructor(readonly pid: number) {
    super(`keitrad is already running (pid ${pid})`);
    this.name = "DaemonAlreadyRunningError";
  }
}

export interface RecoveryReport {
  failed: string[];
  publishingInterrupted: string[];
  leftQueued: string[];
}

/** Statuses in which some process must be actively driving the task. */
const IN_FLIGHT: ReadonlySet<TaskStatus> = new Set([
  "ANALYZING",
  "PREPARING",
  "WORKING",
  "TESTING",
  "REVIEWING",
  "PUBLISHING",
]);

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
const MAX_REQUEST_BYTES = 64 * 1024;

/**
 * keitrad: one long-lived process per data directory. It picks up tasks
 * waiting for capacity, runs tasks the TUI hands it, runs push/PRs the user
 * already approved, and on start settles tasks whose runner died. It never
 * approves anything itself: approval is only ever written by the user's
 * CLI/TUI action.
 */
export class Keitrad {
  private server: Server | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly running = new Map<string, Promise<void>>();
  private stopped = false;
  private eventCursor = 0;
  private lastReminderCheck = 0;
  private reminderInFlight = false;

  constructor(
    private readonly core: KeitraCore,
    private readonly paths: DaemonPaths,
    private readonly executor: TaskExecutor,
    private readonly opts: {
      tickMs?: number;
      log?: (line: string) => void;
      chat?: ChatHost;
      /** Desktop notifications, for when the conversation screen isn't in front of the user. */
      notifier?: Notifier;
      reminders?: ReminderSource;
      now?: () => number;
    } = {},
  ) {}

  async start(): Promise<RecoveryReport> {
    this.acquirePidFile();
    const settled = this.core.secretaryMessages.settlePending("\n（Keitraが止まったため、返事はここで途切れています）");
    if (settled) this.log(`settled ${settled} unfinished secretary repl${settled === 1 ? "y" : "ies"}`);
    this.eventCursor = this.core.events.latestId();
    const report = this.recover();
    await this.listen();
    this.timer = setInterval(() => this.tick(), this.opts.tickMs ?? 2000);
    this.log(`keitrad started (pid ${process.pid})`);
    return report;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.opts.chat?.stop().catch(() => undefined);
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    rmSync(this.paths.socketPath, { force: true });
    if (existsSync(this.paths.pidPath) && readFileSync(this.paths.pidPath, "utf8").trim() === String(process.pid)) {
      rmSync(this.paths.pidPath, { force: true });
    }
    this.log("keitrad stopped");
  }

  /** Resolves when every task this process started has finished its turn. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running.values()]);
  }

  runningTaskIds(): string[] {
    return [...this.running.keys()];
  }

  /**
   * Settles tasks left in flight by a process that's gone: waiting for
   * capacity stays queued, an interrupted push/PR goes back to the user,
   * anything else is marked FAILED with a note saying why.
   */
  recover(): RecoveryReport {
    const report: RecoveryReport = { failed: [], publishingInterrupted: [], leftQueued: [] };
    for (const task of this.core.taskService.list()) {
      if (!IN_FLIGHT.has(task.status) || this.driven(task)) continue;
      if (task.status === "PREPARING" && this.queuedForCapacity(task.id)) {
        report.leftQueued.push(task.id);
        continue;
      }
      for (const session of this.core.sessions.listByTaskId(task.id)) {
        if (session.status === "starting" || session.status === "running") {
          this.core.sessions.updateStatus(session.id, "crashed");
        }
      }
      if (task.status === "PUBLISHING") {
        for (const action of this.core.outboundActions.listByTask(task.id)) {
          if (action.status === "executing") this.core.outboundActions.setStatus(action.id, "executing", "approved");
        }
        this.core.messageService.send(
          {
            taskId: task.id,
            role: "secretary",
            content:
              "GitHubへの送信の途中で処理が止まりました。pushやPRができているかGitHubで確かめてください。" +
              "まだなら `keitra outbound:list " + task.id + "` で確認して、承認済みのものを `keitra outbound:approve <id>` でもう一度実行できます。",
          },
          "system",
        );
        this.core.taskService.transition(task.id, "WAITING_USER", {
          actor: "keitrad",
          reason: "publishing was interrupted",
          waitingKind: "input",
        });
        report.publishingInterrupted.push(task.id);
        continue;
      }
      this.core.messageService.send(
        {
          taskId: task.id,
          role: "secretary",
          content: `このタスクを動かしていた処理が途中で止まりました（${task.status}）。TUIの r かタスクの再実行でやり直せます。`,
        },
        "system",
      );
      this.core.taskService.transition(task.id, "FAILED", {
        actor: "keitrad",
        reason: `the process running this task stopped during ${task.status}`,
      });
      report.failed.push(task.id);
    }
    if (report.failed.length || report.publishingInterrupted.length) {
      this.log(
        `recovered: ${report.failed.length} failed, ${report.publishingInterrupted.length} publishing interrupted`,
      );
    }
    return report;
  }

  /**
   * Turns status changes since the last look into notes for the secretary:
   * a line in the conversation, and a turn for the secretary to report if a
   * chat is running. Changes the secretary made itself are skipped.
   */
  forwardStatusChanges(): number {
    let forwarded = 0;
    for (;;) {
      const events = this.core.events.listSince(this.eventCursor);
      if (events.length === 0) return forwarded;
      for (const event of events) {
        this.eventCursor = Math.max(this.eventCursor, event.id);
        if (event.event !== "TASK_STATUS_CHANGED" || !event.taskId || event.actor === "secretary") continue;
        const to = typeof event.data.to === "string" ? event.data.to : "";
        if (!NOTIFY_ON.has(to)) continue;
        const task = this.core.taskService.get(event.taskId);
        const label =
          to === "WAITING_USER"
            ? (WAITING_LABEL[String(event.data.waitingKind)] ?? "あなた待ち")
            : to === "DONE"
              ? "完了"
              : "失敗";
        const note = `「${task.title}」(${task.id}) が${label}になりました。`;
        forwarded++;
        this.opts.notifier?.notify("Keitra", `「${task.title}」が${label}になりました`);
        this.tell(note, task.id);
      }
    }
  }

  /** At most once a minute: tells the user about calendar events starting soon. */
  async checkReminders(): Promise<number> {
    const reminders = this.opts.reminders;
    const now = this.opts.now?.() ?? Date.now();
    if (!reminders || this.reminderInFlight || now - this.lastReminderCheck < REMINDER_INTERVAL_MS) return 0;
    this.lastReminderCheck = now;
    this.reminderInFlight = true;
    try {
      const due = await reminders.due(new Date(now));
      for (const event of due) {
        const minutes = Math.max(1, Math.round((event.start.getTime() - now) / 60_000));
        const at = clockTime(event.start, reminders.timeZone);
        const where = event.location ? `、場所: ${event.location}` : "";
        this.opts.notifier?.notify("Keitra", `あと${minutes}分で「${event.title}」（${at}〜）`);
        this.tell(`予定のお知らせ: もうすぐ「${event.title}」です（${at}から、あと${minutes}分${where}）。`);
      }
      return due.length;
    } catch (err) {
      this.log(`calendar: ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    } finally {
      this.reminderInFlight = false;
    }
  }

  /** A note for the conversation: through the secretary when it runs, as a plain line otherwise. */
  private tell(note: string, taskId?: string): void {
    if (this.opts.chat) {
      this.opts.chat.notify(note, taskId).catch((err: unknown) => {
        this.log(`secretary notice: ${err instanceof Error ? err.message : String(err)}`);
      });
    } else {
      this.core.secretaryMessages.append({ role: "system", content: note, taskId });
    }
  }

  /** Starts at most one task waiting for capacity per tick, highest priority first. */
  tick(): void {
    if (this.stopped) return;
    this.forwardStatusChanges();
    void this.checkReminders();
    const candidates = this.core.taskService
      .list()
      .filter(
        (task) =>
          task.status === "PREPARING" &&
          !this.running.has(task.id) &&
          !this.driven(task) &&
          this.queuedForCapacity(task.id),
      )
      .sort(
        (a, b) =>
          (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) || a.createdAt.localeCompare(b.createdAt),
      );
    for (const task of candidates) {
      if (!this.core.concurrencyGate.check(task.repositoryId).allowed) continue;
      this.launch(task.id, () => this.executor.resume(task.id, this.repoPathOf(task)));
      return;
    }
  }

  async handle(request: DaemonRequest): Promise<DaemonResponse> {
    switch (request.type) {
      case "ping":
        return { ok: true, pid: process.pid, chat: Boolean(this.opts.chat) };
      case "status":
        return {
          ok: true,
          pid: process.pid,
          running: this.runningTaskIds(),
          queued: this.core.taskService
            .list()
            .filter((t) => t.status === "PREPARING" && this.queuedForCapacity(t.id)).length,
        };
      case "run_task": {
        const task = this.core.taskService.get(request.taskId);
        if (this.running.has(task.id) || (IN_FLIGHT.has(task.status) && this.driven(task))) {
          return { ok: false, error: `task ${task.id} is already running` };
        }
        const repoPath = request.repoPath ?? this.repoPathOf(task);
        this.launch(task.id, () =>
          this.executor.run(task.id, { request: request.request, repoPath, reviewers: request.reviewers }),
        );
        return { ok: true, pid: process.pid, message: `running task ${task.id}` };
      }
      case "execute_outbound": {
        const action = this.core.outbound.get(request.id);
        if (action.status !== "approved") {
          return { ok: false, error: `action ${action.id} is ${action.status}; only approved actions run` };
        }
        const key = `outbound:${action.id}`;
        if (this.running.has(key)) return { ok: false, error: `action ${action.id} is already running` };
        this.launch(key, async () => {
          const result = await this.core.outbound.execute(action.id);
          this.log(`outbound ${action.id}: ${result.status}`);
        });
        return { ok: true, pid: process.pid, message: `running action ${action.id}` };
      }
      case "chat": {
        if (!this.opts.chat) return { ok: false, error: "the secretary chat is not running in this keitrad" };
        const { messageId, reply } = this.opts.chat.send(request.message, { repoPath: request.repoPath });
        // SecretaryChat logs its own failures and writes them into the conversation.
        reply.catch(() => undefined);
        return { ok: true, pid: process.pid, messageId };
      }
      case "shutdown":
        setImmediate(() => void this.stop());
        return { ok: true, pid: process.pid, message: "stopping" };
    }
  }

  private launch(key: string, work: () => Promise<unknown>): void {
    const promise = (async () => {
      try {
        await work();
      } catch (err) {
        this.log(`${key}: ${err instanceof Error ? err.message : String(err)}`);
      }
    })().finally(() => this.running.delete(key));
    this.running.set(key, promise);
  }

  /** Another live process (task:run, queue:process, a TUI) last moved this task. */
  private driven(task: Task): boolean {
    if (this.running.has(task.id)) return true;
    const owner = this.core.tasks.ownerPidOf(task.id);
    return owner !== null && owner !== process.pid && isProcessAlive(owner);
  }

  private queuedForCapacity(taskId: string): boolean {
    return this.core.events.listRecentByTaskId(taskId, 1)[0]?.event === "TASK_QUEUED_FOR_CAPACITY";
  }

  private repoPathOf(task: Task): string {
    return this.core.repositories.getById(task.repositoryId).path;
  }

  private acquirePidFile(): void {
    mkdirSync(dirname(this.paths.pidPath), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.paths.pidPath, "wx", 0o600);
        writeSync(fd, String(process.pid));
        closeSync(fd);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        const pid = Number(readFileSync(this.paths.pidPath, "utf8").trim());
        if (isProcessAlive(pid) && pid !== process.pid) throw new DaemonAlreadyRunningError(pid);
        rmSync(this.paths.pidPath, { force: true });
      }
    }
    throw new Error(`could not create ${this.paths.pidPath}`);
  }

  private listen(): Promise<void> {
    // Only reached while holding the pid file, so a leftover socket is stale.
    rmSync(this.paths.socketPath, { force: true });
    const server = createServer((socket) => this.serve(socket));
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.paths.socketPath, () => {
        chmodSync(this.paths.socketPath, 0o600);
        resolve();
      });
    });
  }

  private serve(socket: Socket): void {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_REQUEST_BYTES) {
        socket.end(`${JSON.stringify({ ok: false, error: "request too large" })}\n`);
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = "";
      void this.answer(line).then((response) => socket.end(`${JSON.stringify(response)}\n`));
    });
  }

  private async answer(line: string): Promise<DaemonResponse> {
    try {
      const parsed = DaemonRequestSchema.safeParse(JSON.parse(line));
      if (!parsed.success) return { ok: false, error: "unknown request" };
      return await this.handle(parsed.data);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private log(line: string): void {
    this.opts.log?.(`${new Date().toISOString()} ${line}`);
  }
}
