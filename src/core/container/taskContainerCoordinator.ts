import type { Task } from "../domain/task.js";
import type { TaskService } from "../tasks/taskService.js";
import type { TaskRepository } from "../db/repositories/taskRepository.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import type { ContainerRecord, ContainerRepository } from "../db/repositories/containerRepository.js";
import type { KeitraConfig } from "../config/configLoader.js";
import { loadRepositoryConfig, type RepositoryConfig } from "../config/repositoryConfig.js";
import { branchNameFor } from "../git/worktreeManager.js";
import type { SkillService } from "../skills/skillService.js";
import { loadSkills } from "../skills/skillLoader.js";
import { selectSkills } from "../skills/skillSelector.js";
import { injectSkills } from "../skills/skillInjector.js";
import type { Skill } from "../domain/skill.js";
import { ContainerError, containerNameFor, type ContainerRuntime } from "./containerRuntime.js";
import type { WorkspaceExchange } from "./workspaceExchange.js";

/** Told to the worker on every task, so its work can be carried out of the container. */
export const CONTAINER_RUNTIME_CONSTRAINTS = [
  "あなたは隔離されたDockerコンテナの中で作業しています。/workspace の外は変更しないでください。",
  "このリポジトリには remote も GitHub の認証情報もありません。push や PR 作成は試みないでください。Keitra が検証後に行います。",
  "作業が終わったら変更を必ず git commit してください。未コミットの変更は取り込まれません。",
  "テストを通すためにテストを消したり弱めたりしないでください。テストを変えた場合は理由を報告してください。",
];

const WORKER_GIT_NAME = "Keitra Worker";
const WORKER_GIT_EMAIL = "keitra-worker@localhost";

/**
 * runtime: container counterpart of TaskWorktreeCoordinator. Prepares a
 * per-task worker container: a clone of the base branch with no remote or
 * credentials, the task's .keitra files injected, and the repository's
 * setup command run.
 */
export class TaskContainerCoordinator {
  constructor(
    private readonly taskService: TaskService,
    private readonly tasks: TaskRepository,
    private readonly events: EventRepository,
    private readonly containers: ContainerRepository,
    private readonly runtime: ContainerRuntime,
    private readonly exchange: WorkspaceExchange,
    private readonly config: KeitraConfig,
    private readonly skillService?: SkillService,
    private readonly skillsDir?: string,
  ) {}

  activeWorker(taskId: string): ContainerRecord | null {
    return this.containers.activeWorker(taskId);
  }

  async prepareTaskInContainer(
    task: Task,
    input: { repoPath: string; explicitSkills?: string[] },
    actor = "user",
  ): Promise<Task> {
    const existing = this.containers.activeWorker(task.id);
    if (existing && (await this.runtime.exists(existing.name))) {
      // Follow-ups reuse the same container so earlier work is still there.
      return this.taskService.get(task.id);
    }
    if (existing) {
      this.containers.setStatus(existing.id, "removed");
    }

    const repoConfig = loadRepositoryConfig(input.repoPath);
    const branchName = branchNameFor(this.config.branch_prefix, task.id, task.title);
    const name = containerNameFor(task.id);
    const image = repoConfig.container.image ?? this.config.container.default_image;

    const seed = await this.exchange.createSeedBundle(input.repoPath, repoConfig.base_branch, task.id);

    await this.runtime.remove(name);
    await this.runtime.create({
      name,
      image,
      taskId: task.id,
      mounts: this.exchange.mountsFor(task.id),
      network: repoConfig.container.network,
      memory: repoConfig.container.memory ?? this.config.container.memory,
      cpus: repoConfig.container.cpus ?? this.config.container.cpus,
      pidsLimit: this.config.container.pids_limit,
    });
    const record = this.containers.create({
      taskId: task.id,
      name,
      image,
      purpose: "worker",
      baseCommit: seed.baseCommit,
    });
    this.events.append({
      event: "CONTAINER_CREATED",
      taskId: task.id,
      actor,
      target: name,
      data: { image, network: repoConfig.container.network, baseCommit: seed.baseCommit },
    });

    try {
      await this.runtime.start(name);
      this.containers.setStatus(record.id, "running");
      await this.exchange.seedWorkspace(name, {
        baseBranch: repoConfig.base_branch,
        branchName,
        gitName: WORKER_GIT_NAME,
        gitEmail: WORKER_GIT_EMAIL,
      });
      const hidden = await this.exchange.hideForbiddenFiles(name, repoConfig.forbidden_paths);

      const updated = this.tasks.updateWorktree(task.id, branchName, null);
      const skills = this.attachSkills(updated, repoConfig, input.explicitSkills, actor);
      const staging = this.exchange.stagingDirFor(task.id);
      injectSkills(staging, updated, skills, { constraints: CONTAINER_RUNTIME_CONSTRAINTS });
      await this.exchange.injectKeitraFiles(name);

      if (repoConfig.container.setup_command) {
        const result = await this.exchange.runSetupCommand(name, repoConfig.container.setup_command);
        this.events.append({
          event: "SETUP_COMMAND_FINISHED",
          taskId: task.id,
          actor: "system",
          target: name,
          data: { command: repoConfig.container.setup_command, exitCode: result.exitCode },
        });
        if (result.exitCode !== 0) {
          throw new ContainerError(
            `setup_command failed with exit code ${result.exitCode}: ${result.stderr.trim().slice(-500)}`,
            result,
          );
        }
      }

      this.events.append({
        event: "WORKSPACE_PREPARED",
        taskId: task.id,
        actor,
        target: name,
        data: {
          branchName,
          baseBranch: repoConfig.base_branch,
          hiddenFiles: hidden,
          skills: skills.map((s) => s.name),
        },
      });
      return updated;
    } catch (err) {
      await this.removeContainer(record, "system", "preparation failed");
      throw err;
    }
  }

  /** Removes the task's containers and exchange files (DONE / CANCELLED). */
  async cleanup(taskId: string, actor: string, reason: string): Promise<void> {
    for (const record of this.containers.listActive().filter((c) => c.taskId === taskId)) {
      await this.removeContainer(record, actor, reason);
    }
    this.exchange.cleanup(taskId);
  }

  private async removeContainer(record: ContainerRecord, actor: string, reason: string): Promise<void> {
    await this.runtime.remove(record.name);
    this.containers.setStatus(record.id, "removed");
    this.events.append({
      event: "CONTAINER_REMOVED",
      taskId: record.taskId,
      actor,
      target: record.name,
      data: { reason, purpose: record.purpose },
    });
  }

  private attachSkills(
    task: Task,
    repoConfig: RepositoryConfig,
    explicitSkills: string[] | undefined,
    actor: string,
  ): Skill[] {
    if (!this.skillService || !this.skillsDir) return [];
    const catalog = loadSkills(this.skillsDir);
    const attached: Skill[] = [];
    for (const s of selectSkills({ explicit: explicitSkills, repositoryConfig: repoConfig })) {
      this.skillService.attach(task.id, s.skillName, { source: s.source, reason: s.reason, actor });
      const skill = catalog.find((c) => c.name === s.skillName);
      if (skill) attached.push(skill);
    }
    return attached;
  }
}
