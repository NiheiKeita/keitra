import type { Command } from "commander";
import { join } from "node:path";
import { KeitraCore, resolvePaths } from "../core/keitraCore.js";
import { ClaudeCodeAdapter } from "../core/agent/adapters/claudeCodeAdapter.js";
import { buildSecretaryFlow, runSavedTask } from "../runtime/flowFactory.js";
import { selfCommand } from "../runtime/selfCommand.js";
import { Keitrad, DaemonAlreadyRunningError } from "../daemon/keitrad.js";
import { daemonPaths, readDaemonPid, sendDaemonRequest } from "../daemon/daemonClient.js";
import { secretaryTools } from "../core/secretary/secretaryTools.js";
import { McpToolServer } from "../core/secretary/mcpServer.js";
import { SecretaryChat } from "../core/secretary/secretaryChat.js";
import { CalendarReminder, CalendarService } from "../core/calendar/calendarService.js";
import { desktopNotifier } from "../core/notify/desktopNotifier.js";
import { launchTaskRun } from "../runtime/taskLauncher.js";
import { ensureDaemon } from "../runtime/daemonControl.js";
import { DEFAULT_SKILLS_DIR } from "./shared.js";

/** keitrad (start/stop/status), the one-shot `chat`, and the hidden MCP server keitrad starts. */
export function registerDaemonCommands(program: Command): void {
  const daemon = program.command("daemon").description("Run keitrad, the background process that keeps tasks moving");

  daemon
    .command("start")
    .description("Start keitrad in the background (or in this terminal with --foreground)")
    .option("--foreground", "run in this terminal instead of detaching")
    .option("--no-chat", "don't host the secretary conversation")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .option("--skills-dir <path>", "override the skills directory", DEFAULT_SKILLS_DIR)
    .action(async (opts: { foreground?: boolean; chat: boolean; dataDir?: string; skillsDir: string }) => {
      const core = KeitraCore.open(opts.dataDir, opts.skillsDir);
      const paths = daemonPaths(core.paths.dataDir);
      const existing = readDaemonPid(paths);
      if (existing) {
        console.log(`keitrad is already running (pid ${existing}).`);
        core.close();
        return;
      }

      if (!opts.foreground) {
        core.close();
        const result = await ensureDaemon({
          dataDir: core.paths.dataDir,
          skillsDir: opts.skillsDir,
          chat: opts.chat,
          explicitDataDir: opts.dataDir,
        });
        if (result.ok) {
          console.log(`keitrad started (pid ${result.pid}). Log: ${result.logPath}`);
        } else {
          console.error(`keitrad did not answer; see ${result.logPath}`);
          process.exitCode = 1;
        }
        return;
      }

      const flowFor = (agent: "claude-code" | "codex") => buildSecretaryFlow(core, { skillsDir: opts.skillsDir, agent });
      const calendar = CalendarService.fromConfig(core.config.calendar);
      const mcpCommand = selfCommand(["mcp:secretary", "--data-dir", core.paths.dataDir]);
      const chat = opts.chat
        ? new SecretaryChat(core, {
            adapterFactory: () => new ClaudeCodeAdapter({ logsDir: core.paths.logsDir }),
            mcpServer: { name: "keitra", command: mcpCommand.command, args: mcpCommand.args, env: [] },
            skillPath: join(opts.skillsDir, "secretary", "conversation.md"),
            workspaceDir: join(core.paths.dataDir, "secretary-workspace"),
            log: (line) => console.log(`${new Date().toISOString()} ${line}`),
          })
        : undefined;
      const keitrad = new Keitrad(
        core,
        paths,
        {
          run: (taskId, runOpts) => runSavedTask(core, flowFor(core.taskService.get(taskId).agent), taskId, runOpts),
          resume: (taskId, repoPath) => flowFor(core.taskService.get(taskId).agent).resumeQueuedTask(taskId, { repoPath }),
        },
        // In the background, stdout is already the log file.
        {
          log: (line) => console.log(line),
          chat,
          notifier: desktopNotifier(core.config.desktop_notifications),
          reminders: calendar.configured
            ? new CalendarReminder(calendar, core.config.calendar.remind_minutes_before)
            : undefined,
        },
      );
      try {
        const report = await keitrad.start();
        if (report.leftQueued.length) console.log(`${report.leftQueued.length} task(s) waiting for capacity`);
      } catch (err) {
        core.close();
        if (err instanceof DaemonAlreadyRunningError) {
          console.log(err.message);
          return;
        }
        throw err;
      }
      const shutdown = (): void => {
        void keitrad
          .stop()
          .then(() => keitrad.idle())
          .finally(() => {
            core.close();
            process.exit(0);
          });
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
    });

  daemon
    .command("stop")
    .description("Stop keitrad (running tasks are settled the next time it starts)")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action(async (opts: { dataDir?: string }) => {
      const paths = daemonPaths(resolvePaths(opts.dataDir).dataDir);
      const pid = readDaemonPid(paths);
      if (!pid) {
        console.log("keitrad is not running.");
        return;
      }
      const reply = await sendDaemonRequest(paths, { type: "shutdown" });
      if (!reply?.ok) process.kill(pid, "SIGTERM");
      console.log(`Stopping keitrad (pid ${pid}).`);
    });

  daemon
    .command("status")
    .description("Show whether keitrad is running and what it is doing")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action(async (opts: { dataDir?: string }) => {
      const paths = daemonPaths(resolvePaths(opts.dataDir).dataDir);
      const reply = await sendDaemonRequest(paths, { type: "status" });
      if (!reply?.ok) {
        console.log("keitrad is not running.");
        return;
      }
      console.log(`keitrad is running (pid ${reply.pid}).`);
      console.log(`running: ${reply.running?.length ? reply.running.join(", ") : "(nothing)"}`);
      console.log(`waiting for capacity: ${reply.queued ?? 0}`);
    });

  program
    .command("chat")
    .description("Talk to the secretary (needs keitrad: keitra daemon start)")
    .argument("[message...]", "what to say; without it, shows the recent conversation")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .option("--timeout <seconds>", "how long to wait for the reply", "600")
    .action(async (words: string[], opts: { dataDir?: string; timeout: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      try {
        const label = { user: "あなた", secretary: "秘書", system: "Keitra" } as const;
        if (words.length === 0) {
          for (const m of core.secretaryMessages.recent(20)) console.log(`${label[m.role]}: ${m.content}\n`);
          return;
        }
        const paths = daemonPaths(core.paths.dataDir);
        const reply = await sendDaemonRequest(paths, { type: "chat", message: words.join(" ") });
        if (!reply) {
          console.error("keitrad is not running. Start it with `keitra daemon start`.");
          process.exitCode = 1;
          return;
        }
        if (!reply.ok || reply.messageId === undefined) {
          console.error(reply.ok ? "keitrad did not take the message" : reply.error);
          process.exitCode = 1;
          return;
        }
        const deadline = Date.now() + Number(opts.timeout) * 1000;
        let printed = 0;
        while (Date.now() < deadline) {
          const answer = core.secretaryMessages.listAfter(reply.messageId).find((m) => m.role === "secretary");
          if (answer) {
            process.stdout.write(answer.content.slice(printed));
            printed = answer.content.length;
            if (!answer.pending) {
              process.stdout.write("\n");
              return;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        console.error("\n(no reply yet; see it later with `keitra chat`)");
      } finally {
        core.close();
      }
    });

  /** Started by keitrad's secretary session as its MCP server; speaks JSON-RPC on stdin/stdout. */
  program
    .command("mcp:secretary", { hidden: true })
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action(async (opts: { dataDir?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      const tools = secretaryTools(
        core,
        { run: (taskId, request, repoPath) => launchTaskRun(core, repoPath, taskId, request) },
        CalendarService.fromConfig(core.config.calendar),
      );
      try {
        await new McpToolServer(tools, { name: "keitra", version: program.version() ?? "0.0.0" }).serve(
          process.stdin,
          process.stdout,
        );
      } finally {
        core.close();
      }
    });
}
