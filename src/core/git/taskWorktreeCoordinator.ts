import type { NewTask, Task } from "../domain/task.js";
import { existsSync } from "node:fs";
import type { TaskService } from "../tasks/taskService.js";
import type { TaskRepository } from "../db/repositories/taskRepository.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import type { KeitraConfig } from "../config/configLoader.js";
import { loadRepositoryConfig } from "../config/repositoryConfig.js";
import { WorktreeManager, branchNameFor, worktreePathFor } from "./worktreeManager.js";
import type { SkillService } from "../skills/skillService.js";
import { loadSkills } from "../skills/skillLoader.js";
import { selectSkills } from "../skills/skillSelector.js";
import { injectSkills } from "../skills/skillInjector.js";
import { ensureWithinRoot } from "../security/pathGuard.js";

/**
 * Wires task creation/cancellation to worktree creation/removal, per Phase 4's
 * goal: creating a task automatically creates a branch+worktree, and
 * cancelling (or completing) a task cleans it up.
 */
export class TaskWorktreeCoordinator {
  constructor(
    private readonly taskService: TaskService,
    private readonly tasks: TaskRepository,
    private readonly events: EventRepository,
    private readonly config: KeitraConfig,
    private readonly worktrees: WorktreeManager = new WorktreeManager(),
    private readonly skillService?: SkillService,
    private readonly skillsDir?: string,
  ) {}

  private containerCleanup?: (taskId: string, actor: string, reason: string) => Promise<void>;

  /** Lets cancel/archive also remove a task's worker containers (runtime: container). */
  setContainerCleanup(fn: (taskId: string, actor: string, reason: string) => Promise<void>): void {
    this.containerCleanup = fn;
  }

  async createTaskWithWorktree(
    input: NewTask & { repoPath: string; repoName?: string; explicitSkills?: string[] },
    actor = "user",
  ): Promise<Task> {
    const task = this.taskService.create(input, actor);
    return this.prepareTaskWithWorktree(task, input, actor);
  }

  async prepareTaskWithWorktree(
    task: Task,
    input: { repoPath: string; repoName?: string; explicitSkills?: string[] },
    actor = "user",
  ): Promise<Task> {
    if (task.worktreePath) return task;

    const repoConfig = loadRepositoryConfig(input.repoPath);
    const branchName = branchNameFor(this.config.branch_prefix, task.id, task.title);
    const worktreePath = worktreePathFor(
      this.config.worktree_root,
      input.repoName ?? input.repoPath.split("/").filter(Boolean).pop() ?? "repo",
      task.id,
    );
    // Defense in depth: worktreePathFor() already slugifies the task title,
    // but this is the hard boundary that guarantees we never operate outside
    // the configured worktree_root, however the path was constructed.
    ensureWithinRoot(worktreePath, this.config.worktree_root);

    await this.worktrees.createWorktree({
      repoPath: input.repoPath,
      worktreePath,
      branchName,
      baseBranch: repoConfig.base_branch,
    });

    const updated = this.tasks.updateWorktree(task.id, branchName, worktreePath);
    this.events.append({
      event: "WORKTREE_CREATED",
      taskId: task.id,
      actor,
      data: { branchName, worktreePath, baseBranch: repoConfig.base_branch },
    });

    if (this.skillService && this.skillsDir) {
      const catalog = loadSkills(this.skillsDir);
      const selected = selectSkills({
        explicit: input.explicitSkills,
        repositoryConfig: repoConfig,
      });
      const attachedSkills = [];
      for (const s of selected) {
        this.skillService.attach(task.id, s.skillName, {
          source: s.source,
          reason: s.reason,
          actor,
        });
        const skill = catalog.find((c) => c.name === s.skillName);
        if (skill) attachedSkills.push(skill);
      }
      injectSkills(worktreePath, updated, attachedSkills);
    }

    return updated;
  }

  async cancelAndCleanup(
    taskId: string,
    repoPath: string,
    opts: { actor: string; reason?: string; force?: boolean },
  ): Promise<Task> {
    const cancelled = this.taskService.cancel(taskId, opts);
    await this.containerCleanup?.(taskId, opts.actor, opts.reason ?? "task cancelled");
    if (cancelled.worktreePath) {
      await this.worktrees.removeWorktree(repoPath, cancelled.worktreePath, { force: opts.force });
      this.events.append({
        event: "WORKTREE_REMOVED",
        taskId,
        actor: opts.actor,
        data: { worktreePath: cancelled.worktreePath },
      });
      return this.tasks.updateWorktree(taskId, null, null);
    }
    return cancelled;
  }

  async archiveAndCleanup(
    taskId: string,
    repoPath: string,
    opts: { actor: string; reason?: string; force?: boolean },
  ): Promise<Task> {
    const archived = this.taskService.archive(taskId, opts);
    await this.containerCleanup?.(taskId, opts.actor, opts.reason ?? "task archived");
    if (!archived.worktreePath) return archived;

    const existingWorktrees = await this.worktrees.listWorktrees(repoPath);
    const exists =
      existsSync(archived.worktreePath) ||
      existingWorktrees.some((worktree) => worktree.path === archived.worktreePath);
    if (exists) {
      await this.worktrees.removeWorktree(repoPath, archived.worktreePath, { force: opts.force });
    }

    this.events.append({
      event: "WORKTREE_REMOVED",
      taskId,
      actor: opts.actor,
      data: { worktreePath: archived.worktreePath, alreadyMissing: !exists },
    });
    return this.tasks.updateWorktree(taskId, null, null);
  }
}
