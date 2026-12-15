#!/usr/bin/env node
import React from "react";
import { Command } from "commander";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { KeitraCore, resolvePaths } from "./core/keitraCore.js";
import { runDoctor } from "./core/doctor.js";
import { ClaudeCodeAdapter } from "./core/agent/adapters/claudeCodeAdapter.js";
import { CodexAdapter } from "./core/agent/adapters/codexAdapter.js";
import type { SessionUpdate } from "./core/agent/acpSchemas.js";
import { SecretaryFlow } from "./core/secretary/secretaryFlow.js";
import { SecretaryPlanError } from "./core/secretary/secretary.js";
import { ApprovalService } from "./core/approvals/approvalService.js";
import { TaskCompletionCoordinator } from "./core/completion/taskCompletionCoordinator.js";
import { MacNotifier } from "./core/notify/macNotifier.js";
import {
  ContainerRuntime,
  CONTAINER_WORKSPACE,
  containerNameFor,
} from "./core/container/containerRuntime.js";
import { selectAuthEnv } from "./core/container/containerEnv.js";
import { agentCommandInContainer } from "./core/container/containerAgent.js";
import { branchFromIncoming, hasIncomingResult, incomingDiff } from "./core/container/incomingResult.js";
import { buildSecretaryFlow, containerModeFor, runSavedTask } from "./runtime/flowFactory.js";
import { selfCommand } from "./runtime/selfCommand.js";
import { Keitrad, DaemonAlreadyRunningError } from "./daemon/keitrad.js";
import { daemonPaths, readDaemonPid, sendDaemonRequest } from "./daemon/daemonClient.js";
import { secretaryTools } from "./core/secretary/secretaryTools.js";
import { McpToolServer } from "./core/secretary/mcpServer.js";
import { SecretaryChat } from "./core/secretary/secretaryChat.js";
import { CalendarReminder, CalendarService, looksAvailabilityOnly } from "./core/calendar/calendarService.js";
import { addCalendarSource, CALENDAR_PROVIDERS, checkCalendarUrl, maskCalendarUrl, type CalendarProvider } from "./core/config/calendarSetup.js";
import { createInterface } from "node:readline/promises";
import { clockTime, dateTimeLabel } from "./core/calendar/timeZone.js";
import { desktopNotifier } from "./core/notify/desktopNotifier.js";
import { chatUnavailableReason, registerRepo, sendToSecretary } from "./runtime/chatSession.js";
import { launchTaskRun } from "./runtime/taskLauncher.js";
import { dockerAvailable, writeRepositoryConfig } from "./runtime/repoInit.js";
import { ensureDaemon } from "./runtime/daemonControl.js";

// `src/cli.ts` and its compiled `dist/cli.js` are both direct children of the
// package root, so `<here>/../skills` resolves to `<root>/skills` either way.
const DEFAULT_SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "skills");

const program = new Command();

program
  .name("keitra")
  .description("Terminal manager for AI coding agents")
  .version("0.1.0")
  .addHelpText("after", "\nRun `keitra` without a command to launch the interactive TUI.");

program
  .command("init")
  .description("Initialize the Keitra data directory and database")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .option("--repo <path>", "also write <repo>/.keitra/repository.yaml if it doesn't exist")
  .option("--runtime <runtime>", "host or container (default: container when Docker answers, else host)")
  .action((opts: { dataDir?: string; repo?: string; runtime?: string }) => {
    const core = KeitraCore.init(opts.dataDir);
    console.log(`Initialized Keitra data directory at ${core.paths.dataDir}`);
    console.log(`Database: ${core.paths.dbPath}`);
    console.log(`Config:   ${core.paths.configPath}`);
    core.close();
    if (!opts.repo) return;
    if (opts.runtime && opts.runtime !== "host" && opts.runtime !== "container") {
      console.error("--runtime must be host or container");
      process.exitCode = 1;
      return;
    }
    const docker = dockerAvailable();
    const runtime = (opts.runtime as "host" | "container" | undefined) ?? (docker ? "container" : "host");
    const result = writeRepositoryConfig(opts.repo, runtime);
    if (result.created) {
      console.log(`Repo:     ${result.path} (runtime: ${runtime})`);
    } else {
      console.log(`Repo:     ${result.path} already exists; left as it is`);
    }
    if (runtime === "container" && !docker) {
      console.log("Docker did not answer. Start Docker before running tasks in containers.");
    } else if (runtime === "host" && docker && !opts.runtime) {
      console.log("Tip: Docker is available; `runtime: container` isolates each task in its own container.");
    }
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
      const icon = check.optional ? "!" : check.ok ? "✓" : "✗";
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
  .command("container:test")
  .description("Start a throwaway worker container and send one ACP round trip to Claude Code inside it")
  .argument("<message>", "message to send")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .option("--image <image>", "worker image (default: config container.default_image)")
  .action(async (message: string, opts: { dataDir?: string; image?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const runtime = new ContainerRuntime();
    const name = containerNameFor(`test-${Date.now()}`);
    const containerConfig = core.config.container;
    let adapter: ClaudeCodeAdapter | null = null;
    try {
      const available = await runtime.isAvailable();
      if (!available.ok) {
        console.error(`Docker is not available: ${available.detail}`);
        process.exitCode = 1;
        return;
      }
      await runtime.create({
        name,
        image: opts.image ?? containerConfig.default_image,
        taskId: "container-test",
        mounts: [],
        network: "default",
        memory: containerConfig.memory,
        cpus: containerConfig.cpus,
        pidsLimit: containerConfig.pids_limit,
      });
      await runtime.start(name);
      console.log(`Started ${name}`);
      const forwardEnv = selectAuthEnv(containerConfig.auth_env);
      const { command, args } = agentCommandInContainer("claude-code", name, forwardEnv);
      adapter = new ClaudeCodeAdapter({ logsDir: core.paths.logsDir, command, args });
      const caps = await adapter.initialize();
      console.log(`Connected to ${caps.agentName} (protocol v${caps.protocolVersion}) inside the container`);
      const { sessionId } = await adapter.newSession({ cwd: CONTAINER_WORKSPACE });
      adapter.onUpdate(sessionId, (update: SessionUpdate) => {
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = (update as { content?: { text?: string } }).content;
          if (content?.text) process.stdout.write(content.text);
        }
      });
      const result = await adapter.prompt(sessionId, message);
      console.log(`\n[stopReason: ${result.stopReason}]`);
    } finally {
      await adapter?.stop();
      await runtime.remove(name).catch(() => undefined);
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
  .option("--skills-dir <path>", "override the skills directory", DEFAULT_SKILLS_DIR)
  .action(
    async (
      title: string,
      opts: {
        description: string;
        priority: string;
        dataDir?: string;
        repoPath: string;
        worktree: boolean;
        skillsDir: string;
      },
    ) => {
      const core = KeitraCore.open(opts.dataDir, opts.skillsDir);
      const repo = core.repositories.ensure(
        opts.repoPath,
        opts.repoPath.split("/").pop() ?? "repo",
      );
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
  .option("--archived", "list archived tasks instead")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((opts: { archived?: boolean; dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const tasks = opts.archived ? core.taskService.listArchived() : core.taskService.list();
    for (const task of tasks) {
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
        console.log(
          `${event.timestamp}  ${event.event}  actor=${event.actor}  ${JSON.stringify(event.data)}`,
        );
      }
    }
    core.close();
  });

program
  .command("task:run")
  .description("Run a saved task through the secretary and working agent")
  .argument("<id>", "task id")
  .option("--request <text>", "request text to send; defaults to the first saved user message")
  .option("--repo-path <path>", "repository path (default: cwd)", process.cwd())
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .option("--skills-dir <path>", "override the skills directory", DEFAULT_SKILLS_DIR)
  .option("--agent <agent>", "worker agent: claude-code|codex", "claude-code")
  .option(
    "--reviewer <names...>",
    "reviewers for this run, e.g. copilot codex (overrides review.reviewers; runtime: container only)",
  )
  .action(
    async (
      id: string,
      opts: {
        request?: string;
        repoPath: string;
        dataDir?: string;
        skillsDir: string;
        agent: string;
        reviewer?: string[];
      },
    ) => {
      const core = KeitraCore.open(opts.dataDir, opts.skillsDir);
      const flow = buildSecretaryFlow(core, {
        skillsDir: opts.skillsDir,
        agent: opts.agent === "codex" ? "codex" : "claude-code",
      });
      try {
        const result = await runSavedTask(core, flow, id, {
          request: opts.request,
          repoPath: opts.repoPath,
          reviewers: opts.reviewer,
          onAgentText: (chunk) => process.stdout.write(chunk),
        });
        console.log(
          result.queuedReason ? `\n\nTask: ${id} queued (${result.queuedReason})` : `\n\nTask: ${id} (${result.status})`,
        );
      } finally {
        core.close();
      }
    },
  );

program
  .command("task:archive")
  .description("Hide a task from the default task list without deleting its history")
  .argument("<id>", "task id")
  .option("-r, --reason <text>", "archive reason")
  .option("--repo-path <path>", "repository path (default: cwd)", process.cwd())
  .option("--force", "force-remove the task worktree if it has uncommitted changes")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action(async (id: string, opts: { reason?: string; repoPath: string; force?: boolean; dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const task = await core.taskWorktrees.archiveAndCleanup(id, opts.repoPath, {
      actor: "user",
      reason: opts.reason,
      force: opts.force,
    });
    console.log(`Archived task ${task.id}.`);
    core.close();
  });

program
  .command("task:unarchive")
  .description("Return an archived task to the default task list")
  .argument("<id>", "task id")
  .option("-r, --reason <text>", "unarchive reason")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((id: string, opts: { reason?: string; dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const task = core.taskService.unarchive(id, {
      actor: "user",
      reason: opts.reason,
    });
    console.log(`Unarchived task ${task.id}.`);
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

program
  .command("task:diff")
  .description("Show the verified changes of a container task (refs/keitra/incoming/<id>)")
  .argument("<id>", "task id")
  .option("--stat", "show only the changed-files summary")
  .option("--repo-path <path>", "repository path (default: cwd)", process.cwd())
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action(async (id: string, opts: { stat?: boolean; repoPath: string; dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    try {
      const worker = core.containers.latestWorker(id);
      if (!worker?.baseCommit || !(await hasIncomingResult(opts.repoPath, id))) {
        console.error(`Task ${id} has no verified container result yet.`);
        process.exitCode = 1;
        return;
      }
      process.stdout.write(await incomingDiff(opts.repoPath, id, worker.baseCommit, { stat: opts.stat }));
    } finally {
      core.close();
    }
  });

program
  .command("task:checkout")
  .description("Create a local branch from a container task's verified result (does not switch to it)")
  .argument("<id>", "task id")
  .option("-b, --branch <name>", "branch name (default: the task's branch)")
  .option("--force", "overwrite the branch if it already exists")
  .option("--repo-path <path>", "repository path (default: cwd)", process.cwd())
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action(
    async (id: string, opts: { branch?: string; force?: boolean; repoPath: string; dataDir?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      try {
        const task = core.taskService.get(id);
        const branch = opts.branch ?? task.branchName;
        if (!branch || !(await hasIncomingResult(opts.repoPath, id))) {
          console.error(`Task ${id} has no verified container result yet.`);
          process.exitCode = 1;
          return;
        }
        await branchFromIncoming(opts.repoPath, id, branch, { force: opts.force });
        console.log(`Created branch ${branch}. Switch to it with: git switch ${branch}`);
      } finally {
        core.close();
      }
    },
  );

program
  .command("skill:list")
  .description("List the skill catalog (loaded from the skills/ directory)")
  .option("--skills-dir <path>", "override the skills directory", DEFAULT_SKILLS_DIR)
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((opts: { skillsDir: string; dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    core.skillService.syncCatalog(opts.skillsDir);
    for (const skill of core.skillService.listCatalog()) {
      console.log(`${skill.name}  ${skill.description}`);
    }
    core.close();
  });

program
  .command("skill:attach")
  .description("Attach a skill to a task")
  .argument("<taskId>", "task id")
  .argument("<skillName>", "skill name")
  .option("-r, --reason <text>", "why this skill is being attached")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((taskId: string, skillName: string, opts: { reason?: string; dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    core.skillService.attach(taskId, skillName, {
      source: "user",
      reason: opts.reason,
      actor: "user",
    });
    console.log(`Attached '${skillName}' to task ${taskId}`);
    core.close();
  });

program
  .command("skill:detach")
  .description("Detach a skill from a task")
  .argument("<taskId>", "task id")
  .argument("<skillName>", "skill name")
  .option("-r, --reason <text>", "why this skill is being detached")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((taskId: string, skillName: string, opts: { reason?: string; dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const result = core.skillService.detach(taskId, skillName, {
      actor: "user",
      reason: opts.reason,
    });
    if (!result) {
      console.log(`'${skillName}' was not attached to task ${taskId}`);
    } else {
      console.log(`Detached '${skillName}' from task ${taskId}`);
    }
    core.close();
  });

program
  .command("ask")
  .description("Turn a natural language request into a task and launch the working agent")
  .argument("<request>", "what you want done, in natural language")
  .option("--repo-path <path>", "repository path (default: cwd)", process.cwd())
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .option("--skills-dir <path>", "override the skills directory", DEFAULT_SKILLS_DIR)
  .option("--agent <agent>", "worker agent: claude-code|codex", "claude-code")
  .option(
    "--reviewer <names...>",
    "reviewers for this run, e.g. copilot codex (overrides review.reviewers; runtime: container only)",
  )
  .action(
    async (
      request: string,
      opts: { repoPath: string; dataDir?: string; skillsDir: string; agent: string; reviewer?: string[] },
    ) => {
      const core = KeitraCore.open(opts.dataDir, opts.skillsDir);
      const repo = core.repositories.ensure(
        opts.repoPath,
        opts.repoPath.split("/").pop() ?? "repo",
      );
      const secretarySkillPath = join(opts.skillsDir, "secretary", "secretary.md");
      const notifier = new MacNotifier();
      const approvalService = new ApprovalService(
        core.approvals,
        core.events,
        core.taskService,
        notifier,
      );
      const workerAdapterFactory = (): ClaudeCodeAdapter | CodexAdapter =>
        opts.agent === "codex"
          ? new CodexAdapter()
          : new ClaudeCodeAdapter({ logsDir: core.paths.logsDir });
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

      const flow = new SecretaryFlow(
        core.taskService,
        core.taskWorktrees,
        core.messageService,
        core.events,
        core.sessions,
        () => new ClaudeCodeAdapter({ logsDir: core.paths.logsDir }),
        workerAdapterFactory,
        secretarySkillPath,
        approvalService,
        completionCoordinator,
        core.concurrencyGate,
        containerModeFor(core, opts.agent === "codex" ? "codex" : "claude-code"),
      );

      console.log("Secretary is planning...");
      try {
        const result = await flow.ask(request, {
          repoPath: opts.repoPath,
          repositoryId: repo.id,
          onAgentText: (chunk) => process.stdout.write(chunk),
          reviewers: opts.reviewer,
        });
        console.log(`\n\nTask:     ${result.task.id} (${result.task.status})`);
        console.log(`Title:    ${result.plan.plan.title}`);
        console.log(`Priority: ${result.plan.plan.priority}`);
        console.log(`Skills:   ${result.plan.plan.skills.join(", ") || "(none)"}`);
        console.log(`Worktree: ${result.task.worktreePath}`);
        if (result.queued) {
          console.log(`Queued: waiting for capacity (${result.reason})`);
          console.log(`Run \`keitra queue:process\` once a slot frees up.`);
        } else {
          console.log(`[stopReason: ${result.agentStopReason}]`);
        }
      } catch (err) {
        if (err instanceof SecretaryPlanError) {
          console.error(`Secretary failed to produce a valid plan: ${err.message}`);
          process.exitCode = 1;
        } else {
          throw err;
        }
      } finally {
        core.close();
      }
    },
  );

program
  .command("approval:list")
  .description("List pending approvals for a task")
  .argument("<taskId>", "task id")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((taskId: string, opts: { dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const pending = core.approvals.listPending(taskId);
    if (pending.length === 0) {
      console.log("No pending approvals.");
    }
    for (const approval of pending) {
      const title =
        (approval.request as { toolCall?: { title?: string } }).toolCall?.title ?? "(unknown)";
      console.log(`${approval.id}  ${title}  (requested ${approval.createdAt})`);
    }
    core.close();
  });

program
  .command("approval:grant")
  .description("Grant a pending approval, letting the blocked agent proceed")
  .argument("<approvalId>", "approval id (from approval:list)")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((approvalId: string, opts: { dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const approval = core.approvals.decide(Number(approvalId), "granted");
    console.log(`Approval ${approval.id} granted.`);
    core.close();
  });

program
  .command("approval:deny")
  .description("Deny a pending approval; the agent will be told its request was rejected")
  .argument("<approvalId>", "approval id (from approval:list)")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((approvalId: string, opts: { dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const approval = core.approvals.decide(Number(approvalId), "denied");
    console.log(`Approval ${approval.id} denied.`);
    core.close();
  });

function describeOutbound(action: { id: number; taskId: string; kind: string; status: string; payloadJson: string }): string {
  const payload = JSON.parse(action.payloadJson) as { remote?: string; branch?: string; base?: string; draft?: boolean };
  return `${action.id}  [${action.status}]  ${action.kind}  ${payload.remote}/${payload.branch} -> ${payload.base}${payload.draft ? " (draft)" : ""}  task ${action.taskId}`;
}

program
  .command("outbound:list")
  .description("List pushes/PRs Keitra proposed (waiting ones by default)")
  .argument("[taskId]", "only this task (shows every status)")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((taskId: string | undefined, opts: { dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const actions = taskId ? core.outbound.listByTask(taskId) : core.outbound.listPending();
    if (actions.length === 0) console.log(taskId ? "No outbound actions for this task." : "Nothing waits for approval.");
    for (const action of actions) console.log(describeOutbound(action));
    core.close();
  });

program
  .command("outbound:show")
  .description("Show exactly what an outbound action would push and post")
  .argument("<id>", "action id (from outbound:list)")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((id: string, opts: { dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const action = core.outbound.get(Number(id));
    const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
    console.log(describeOutbound(action));
    console.log(`commit:  ${String(payload.headCommit)}`);
    console.log(`title:   ${String(payload.title)}`);
    console.log("");
    console.log(String(payload.body));
    if (action.result) console.log(`\nresult:  ${JSON.stringify(action.result)}`);
    core.close();
  });

program
  .command("outbound:approve")
  .description("Approve a proposed push/PR and run it now (also re-runs one that needed setup)")
  .argument("<id>", "action id (from outbound:list)")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action(async (id: string, opts: { dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    try {
      const actionId = Number(id);
      if (core.outbound.get(actionId).status === "proposed") core.outbound.approve(actionId, "user");
      const result = await core.outbound.execute(actionId);
      if (result.status === "executed") console.log(`Pull request created: ${result.url}`);
      else {
        console.error(result.status === "needs_setup" ? `Needs setup: ${result.message}` : `Failed: ${result.message}`);
        process.exitCode = 1;
      }
    } finally {
      core.close();
    }
  });

program
  .command("outbound:deny")
  .description("Decline a proposed push/PR; the verified result stays local (task:diff / task:checkout)")
  .argument("<id>", "action id (from outbound:list)")
  .option("-r, --reason <text>", "why")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((id: string, opts: { dataDir?: string; reason?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const action = core.outbound.deny(Number(id), "user", opts.reason);
    console.log(`Outbound action ${action.id} declined.`);
    core.close();
  });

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

const ENTER_ALT_SCREEN = "\x1B[?1049h\x1B[2J\x1B[H";
const EXIT_ALT_SCREEN = "\x1B[?1000l\x1B[?1006l\x1B[?25h\x1B[2J\x1B[H\x1B[?1049l";

let isTuiFullScreen = false;

function enterTuiFullScreen(): void {
  if (!process.stdout.isTTY || isTuiFullScreen) return;

  process.stdout.write(ENTER_ALT_SCREEN);
  isTuiFullScreen = true;
}

function leaveTuiFullScreen(): void {
  if (!process.stdout.isTTY || !isTuiFullScreen) return;

  process.stdout.write(EXIT_ALT_SCREEN);
  isTuiFullScreen = false;
}

async function launchTui(opts: { dataDir?: string; repoPath: string }): Promise<void> {
  const core = KeitraCore.open(opts.dataDir);
  enterTuiFullScreen();
  process.once("exit", leaveTuiFullScreen);
  try {
    const { render } = await import("ink");
    const { App } = await import("./tui/App.js");
    // incrementalRendering rewrites only the lines that changed instead of
    // erasing and redrawing the whole frame, which removes most flicker.
    const instance = render(React.createElement(App, { core, repoPath: opts.repoPath }), {
      incrementalRendering: true,
    });
    await instance.waitUntilExit();
  } finally {
    process.off("exit", leaveTuiFullScreen);
    leaveTuiFullScreen();
    core.close();
  }
}

program
  .command("calendar:check")
  .description("Read the calendars in ~/.keitra/config.yaml and list what's coming up, to check the setup")
  .option("--hours <n>", "how far ahead to look", "24")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action(async (opts: { hours: string; dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    try {
      const calendar = CalendarService.fromConfig(core.config.calendar);
      if (!calendar.configured) {
        console.log(`No calendar set up. Add one with \`keitra calendar:add outlook\` (or google / icloud), or under calendar.sources in ${core.paths.configPath}.`);
        return;
      }
      const now = new Date();
      const { events, errors } = await calendar.upcoming(now, new Date(now.getTime() + Number(opts.hours) * 3_600_000));
      for (const e of errors) console.error(`${e.source}: ${e.message}`);
      if (events.length === 0) console.log(`No events in the next ${opts.hours} hours (${calendar.timeZone}).`);
      for (const e of events) {
        const when = e.allDay ? `${dateTimeLabel(e.start, calendar.timeZone).split(" ")[0]} (all day)` : dateTimeLabel(e.start, calendar.timeZone);
        console.log(`${when}  ${e.title}  [${e.source}]`);
      }
      if (looksAvailabilityOnly(events)) console.log(AVAILABILITY_ONLY_HINT);
      if (errors.length) process.exitCode = 1;
    } finally {
      core.close();
    }
  });

const AVAILABILITY_ONLY_HINT =
  "All events show only as busy/予定あり: the calendar was published as availability only. " +
  "Publish it again with 'Can view titles and locations' (タイトルと場所を表示可能) or 'Can view all details' so Keitra can say what's next.";

program
  .command("calendar:add")
  .description("Add a published calendar (Outlook, Google, iCloud) to ~/.keitra/config.yaml and check it can be read")
  .argument("<type>", `where it comes from: ${CALENDAR_PROVIDERS.join(", ")}`)
  .argument("[url]", "the ICS address; leave it out to paste it at a prompt (keeps it out of shell history)")
  .option("--name <name>", "a label for this calendar, e.g. work")
  .option("--force", "save it even if it can't be read right now")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action(async (type: string, url: string | undefined, opts: { name?: string; force?: boolean; dataDir?: string }) => {
    if (!(CALENDAR_PROVIDERS as readonly string[]).includes(type)) {
      console.error(`Unknown calendar type "${type}". Use one of: ${CALENDAR_PROVIDERS.join(", ")} (or edit config.yaml for ics/command).`);
      process.exitCode = 1;
      return;
    }
    let address = url;
    if (!address) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        address = (await rl.question("ICSのアドレスを貼り付けてEnter (ICS address): ")).trim();
      } finally {
        rl.close();
      }
    }
    let checked: string;
    try {
      checked = checkCalendarUrl(address ?? "");
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
      return;
    }
    const core = KeitraCore.open(opts.dataDir);
    try {
      const label = `${type} (${maskCalendarUrl(checked)})`;
      // Read it before saving, so a mistyped address doesn't sit in the config failing every few minutes.
      const calendar = CalendarService.fromConfig({
        ...core.config.calendar,
        sources: [{ type: type as CalendarProvider, url: checked, ...(opts.name ? { name: opts.name } : {}) }],
      });
      const now = new Date();
      const { events, errors } = await calendar.upcoming(now, new Date(now.getTime() + 7 * 24 * 3_600_000));
      if (errors.length && !opts.force) {
        for (const e of errors) console.error(`Couldn't read ${label}: ${e.message}`);
        console.error("Not saved. Check that you copied the ICS link (not the HTML one) and that the calendar is still published.");
        console.error("To save it anyway, run again with --force.");
        process.exitCode = 1;
        return;
      }
      const result = addCalendarSource(core.paths.configPath, core.paths.dataDir, {
        type: type as CalendarProvider,
        url: checked,
        name: opts.name,
      });
      console.log(result.added ? `Added ${label} to ${core.paths.configPath}.` : `${label} is already set up.`);
      if (errors.length) {
        console.log("Saved without reading it (--force).");
      } else if (events.length === 0) {
        console.log(`Read it, and there are no events in the next 7 days (${calendar.timeZone}).`);
      } else {
        console.log(`Read it: ${events.length} events in the next 7 days. Next up:`);
        for (const e of events.slice(0, 3)) {
          const when = e.allDay ? `${dateTimeLabel(e.start, calendar.timeZone).split(" ")[0]} (all day)` : dateTimeLabel(e.start, calendar.timeZone);
          console.log(`  ${when}  ${e.title}`);
        }
        if (looksAvailabilityOnly(events)) console.log(AVAILABILITY_ONLY_HINT);
      }
      if (readDaemonPid(daemonPaths(core.paths.dataDir))) {
        console.log("keitrad is running: restart it to pick this up (`keitra daemon stop`, then `keitra`).");
      }
    } finally {
      core.close();
    }
  });

/** `keitra` on its own: straight into the conversation with the secretary, like `claude`. */
async function launchChat(opts: { dataDir?: string; skillsDir: string; repoPath: string }): Promise<void> {
  const core = KeitraCore.open(opts.dataDir, opts.skillsDir);
  const repo = registerRepo(core, opts.repoPath);
  process.stdout.write("Keitraを起動しています…\r");
  const daemon = await ensureDaemon({
    dataDir: core.paths.dataDir,
    skillsDir: opts.skillsDir,
    explicitDataDir: opts.dataDir,
  });
  process.stdout.write("\x1b[2K\r");
  const calendar = CalendarService.fromConfig(core.config.calendar);
  const nextEvent = calendar.configured
    ? async () => {
        const now = new Date();
        const { events } = await calendar.upcoming(now, new Date(now.getTime() + 6 * 3_600_000));
        const event = events.find((e) => !e.allDay && e.start.getTime() > now.getTime());
        return event ? { title: event.title, at: clockTime(event.start, calendar.timeZone), start: event.start } : null;
      }
    : undefined;
  const next: { how: "quit" | "tui" } = { how: "quit" };
  try {
    const { render } = await import("ink");
    const { ChatApp } = await import("./tui/ChatApp.js");
    const instance = render(
      React.createElement(ChatApp, {
        core,
        repoName: repo?.name ?? null,
        unavailable: chatUnavailableReason(daemon),
        nextEvent,
        send: (text: string) => sendToSecretary(core, text, repo?.path ?? null),
        onExit: (how: "quit" | "tui") => {
          next.how = how;
        },
      }),
      { exitOnCtrlC: false },
    );
    await instance.waitUntilExit();
  } finally {
    core.close();
  }
  if (next.how === "tui") {
    await launchTui({ dataDir: opts.dataDir, repoPath: repo?.path ?? opts.repoPath });
    return;
  }
  console.log("秘書とタスクは裏で動き続けます。止めるときは keitra daemon stop。");
}

program
  .command("start", { isDefault: true })
  .description("Talk to the secretary (what plain `keitra` does); starts keitrad if needed")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .option("--skills-dir <path>", "override the skills directory", DEFAULT_SKILLS_DIR)
  .option("--repo-path <path>", "where you are working (default: cwd)", process.cwd())
  .action(launchChat);

program
  .command("tui")
  .description("Launch the interactive TUI")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .option("--repo-path <path>", "repository path (default: cwd)", process.cwd())
  .action(launchTui);

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

program
  .command("queue:process")
  .description("Resume queued (PREPARING) tasks that are waiting for agent capacity")
  .option("--repo-path <path>", "repository path for resumed tasks (default: cwd)", process.cwd())
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .option("--skills-dir <path>", "override the skills directory", DEFAULT_SKILLS_DIR)
  .action(async (opts: { repoPath: string; dataDir?: string; skillsDir: string }) => {
    const core = KeitraCore.open(opts.dataDir, opts.skillsDir);
    const flow = buildSecretaryFlow(core, { skillsDir: opts.skillsDir });

    const queued = core.taskService
      .list()
      .filter((t) => t.status === "PREPARING")
      .sort(
        (a, b) =>
          (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) ||
          a.createdAt.localeCompare(b.createdAt),
      );

    if (queued.length === 0) {
      console.log("No queued tasks waiting for capacity.");
      core.close();
      return;
    }

    for (const task of queued) {
      console.log(`Resuming task ${task.id} (${task.title})...`);
      const result = await flow.resumeQueuedTask(task.id, { repoPath: opts.repoPath });
      if ("queued" in result) {
        console.log(`  still queued: ${result.reason}`);
        continue;
      }
      console.log(`  -> ${result.task.status} [stopReason: ${result.stopReason}]`);
    }
    core.close();
  });

const argv = process.argv.length === 2 ? [...process.argv, "tui"] : process.argv;
program.parseAsync(argv);
