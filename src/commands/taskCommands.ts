import type { Command } from "commander";
import { KeitraCore } from "../core/keitraCore.js";
import { SecretaryPlanError } from "../core/secretary/secretary.js";
import { branchFromIncoming, hasIncomingResult, incomingDiff } from "../core/container/incomingResult.js";
import { buildSecretaryFlow, runSavedTask } from "../runtime/flowFactory.js";
import { byQueueOrder } from "../core/tasks/queueOrder.js";
import { DEFAULT_SKILLS_DIR } from "./shared.js";

/** Tasks, skills, the one-shot `ask`, and resuming queued tasks. */
export function registerTaskCommands(program: Command): void {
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
        const flow = buildSecretaryFlow(core, {
          skillsDir: opts.skillsDir,
          agent: opts.agent === "codex" ? "codex" : "claude-code",
        });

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
        .sort(byQueueOrder);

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
}
