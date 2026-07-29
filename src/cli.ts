#!/usr/bin/env node
import { Command } from "commander";
import { KeitraCore } from "./core/keitraCore.js";
import { runDoctor } from "./core/doctor.js";
import { ClaudeCodeAdapter } from "./core/agent/adapters/claudeCodeAdapter.js";
import type { SessionUpdate } from "./core/agent/acpSchemas.js";

const program = new Command();

program.name("keitra").description("Terminal manager for AI coding agents").version("0.1.0");

program
  .command("init")
  .description("Initialize the Keitra data directory and database")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((opts: { dataDir?: string }) => {
    const core = KeitraCore.init(opts.dataDir);
    console.log(`Initialized Keitra data directory at ${core.paths.dataDir}`);
    console.log(`Database: ${core.paths.dbPath}`);
    console.log(`Config:   ${core.paths.configPath}`);
    core.close();
  });

program
  .command("doctor")
  .description("Check that the environment is ready to run Keitra")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((opts: { dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const checks = runDoctor(core.paths.dbPath);
    core.close();
    let allOk = true;
    for (const check of checks) {
      const icon = check.ok ? "✓" : "✗";
      console.log(`${icon} ${check.name}: ${check.detail}`);
      if (!check.ok) allOk = false;
    }
    process.exitCode = allOk ? 0 : 1;
  });

program
  .command("agent:test")
  .description("Send one round-trip prompt to Claude Code over ACP")
  .argument("<message>", "message to send")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .option("--cwd <path>", "working directory for the agent session", process.cwd())
  .action(async (message: string, opts: { dataDir?: string; cwd: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const adapter = new ClaudeCodeAdapter({ logsDir: core.paths.logsDir });
    try {
      const caps = await adapter.initialize();
      console.log(`Connected to ${caps.agentName} (protocol v${caps.protocolVersion})`);
      const { sessionId } = await adapter.newSession({ cwd: opts.cwd });
      console.log(`Session: ${sessionId}`);
      adapter.onUpdate(sessionId, (update: SessionUpdate) => {
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = (update as { content?: { text?: string } }).content;
          if (content?.text) process.stdout.write(content.text);
        }
      });
      const result = await adapter.prompt(sessionId, message);
      console.log(`\n[stopReason: ${result.stopReason}]`);
    } finally {
      await adapter.stop();
      core.close();
    }
  });

program
  .command("task:create")
  .description("Create a task for the current repository (also creates a branch + worktree)")
  .argument("<title>", "task title")
  .option("-d, --description <text>", "task description", "")
  .option("-p, --priority <priority>", "low|normal|high|urgent", "normal")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .option("--repo-path <path>", "repository path (default: cwd)", process.cwd())
  .option("--no-worktree", "skip creating a git worktree/branch for this task")
  .action(
    async (
      title: string,
      opts: {
        description: string;
        priority: string;
        dataDir?: string;
        repoPath: string;
        worktree: boolean;
      },
    ) => {
      const core = KeitraCore.open(opts.dataDir);
      const repo = core.repositories.ensure(opts.repoPath, opts.repoPath.split("/").pop() ?? "repo");
      const newTask = {
        repositoryId: repo.id,
        title,
        description: opts.description,
        priority: opts.priority as never,
      };
      const task = opts.worktree
        ? await core.taskWorktrees.createTaskWithWorktree({ ...newTask, repoPath: opts.repoPath })
        : core.taskService.create(newTask);
      console.log(`Created task ${task.id} (${task.status})`);
      if (task.worktreePath) {
        console.log(`Branch:   ${task.branchName}`);
        console.log(`Worktree: ${task.worktreePath}`);
      }
      core.close();
    },
  );

program
  .command("task:list")
  .description("List all tasks")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((opts: { dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    for (const task of core.taskService.list()) {
      console.log(`${task.id}  [${task.status}]  ${task.priority.padEnd(6)}  ${task.title}`);
    }
    core.close();
  });

program
  .command("task:show")
  .description("Show a task, optionally with its event history")
  .argument("<id>", "task id")
  .option("--events", "include the full event history")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((id: string, opts: { events?: boolean; dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const task = core.taskService.get(id);
    console.log(JSON.stringify(task, null, 2));
    if (opts.events) {
      console.log("\n--- events ---");
      for (const event of core.events.listByTaskId(id)) {
        console.log(`${event.timestamp}  ${event.event}  actor=${event.actor}  ${JSON.stringify(event.data)}`);
      }
    }
    core.close();
  });

program
  .command("task:cancel")
  .description("Cancel a task and remove its worktree, if any")
  .argument("<id>", "task id")
  .option("-r, --reason <text>", "cancellation reason")
  .option("--repo-path <path>", "repository path (default: cwd)", process.cwd())
  .option("--force", "force-remove the worktree even if it has uncommitted changes")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action(
    async (
      id: string,
      opts: { reason?: string; repoPath: string; force?: boolean; dataDir?: string },
    ) => {
      const core = KeitraCore.open(opts.dataDir);
      const task = await core.taskWorktrees.cancelAndCleanup(id, opts.repoPath, {
        actor: "user",
        reason: opts.reason,
        force: opts.force,
      });
      console.log(`Task ${task.id} is now ${task.status}`);
      core.close();
    },
  );

program.parseAsync(process.argv);
