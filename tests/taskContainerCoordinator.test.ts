import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { EventRepository } from "../src/core/db/repositories/eventRepository.js";
import { ContainerRepository } from "../src/core/db/repositories/containerRepository.js";
import { TaskService } from "../src/core/tasks/taskService.js";
import { defaultConfig } from "../src/core/config/configLoader.js";
import { ContainerError, ContainerRuntime } from "../src/core/container/containerRuntime.js";
import { WorkspaceExchange } from "../src/core/container/workspaceExchange.js";
import { TaskContainerCoordinator } from "../src/core/container/taskContainerCoordinator.js";
import type { Task } from "../src/core/domain/task.js";
import { LocalDocker } from "./helpers/localDocker.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

describe("TaskContainerCoordinator", () => {
  let db: KeitraDatabase;
  let root: string;
  let repoPath: string;
  let exchangeRoot: string;
  let workspace: string;
  let tasks: TaskRepository;
  let events: EventRepository;
  let containers: ContainerRepository;
  let taskService: TaskService;
  let task: Task;
  let docker: LocalDocker;
  let coordinator: TaskContainerCoordinator;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    db.prepare(`INSERT INTO repositories (id, name, path) VALUES ('repo-1', 'demo', '/tmp/demo')`).run();
    root = mkdtempSync(join(tmpdir(), "keitra-container-coord-"));
    repoPath = join(root, "repo");
    exchangeRoot = join(root, "exchange");
    workspace = join(root, "workspace");
    mkdirSync(repoPath);
    await git(repoPath, "init", "-b", "main");
    await git(repoPath, "config", "user.email", "test@example.com");
    await git(repoPath, "config", "user.name", "Test");
    writeFileSync(join(repoPath, "README.md"), "hello\n");
    writeFileSync(join(repoPath, ".env"), "TOKEN=abc\n");
    await git(repoPath, "add", ".");
    await git(repoPath, "commit", "-m", "init");

    tasks = new TaskRepository(db);
    events = new EventRepository(db);
    containers = new ContainerRepository(db);
    taskService = new TaskService(tasks, events);
    task = taskService.create({ repositoryId: "repo-1", title: "Fix login", description: "SSO is broken" });

    docker = new LocalDocker({
      "/workspace": workspace,
      "/in": join(exchangeRoot, task.id, "in"),
      "/out": join(exchangeRoot, task.id, "out"),
    });
    const runtime = new ContainerRuntime(docker);
    coordinator = new TaskContainerCoordinator(
      taskService,
      tasks,
      events,
      containers,
      runtime,
      new WorkspaceExchange(runtime, exchangeRoot),
      defaultConfig(join(root, "data")),
    );
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  function writeRepoConfig(yaml: string): void {
    mkdirSync(join(repoPath, ".keitra"), { recursive: true });
    writeFileSync(join(repoPath, ".keitra", "repository.yaml"), yaml);
  }

  it("prepares a container workspace with the task files and the container rules", async () => {
    const prepared = await coordinator.prepareTaskInContainer(task, { repoPath });

    expect(prepared.branchName).toMatch(/^keitra\//);
    expect(prepared.worktreePath).toBeNull();
    expect(await git(workspace, "branch", "--show-current")).toBe(prepared.branchName);
    expect(readFileSync(join(workspace, ".keitra", "task.md"), "utf8")).toContain("Fix login");
    expect(readFileSync(join(workspace, ".keitra", "runtime-instructions.md"), "utf8")).toContain("git commit");

    const record = containers.activeWorker(task.id);
    expect(record?.name).toBe(`keitra-task-${task.id}`);
    expect(record?.baseCommit).toBe(await git(repoPath, "rev-parse", "main"));
    const eventTypes = events.listByTaskId(task.id).map((e) => e.event);
    expect(eventTypes).toEqual(expect.arrayContaining(["CONTAINER_CREATED", "WORKSPACE_PREPARED"]));
  });

  it("keeps forbidden files out of the container", async () => {
    writeRepoConfig("forbidden_paths:\n  - .env\n");
    await git(repoPath, "add", ".");
    await git(repoPath, "commit", "-m", "config");
    await coordinator.prepareTaskInContainer(task, { repoPath });
    expect(existsSync(join(workspace, ".env"))).toBe(false);
  });

  it("reuses the running container for follow-ups", async () => {
    await coordinator.prepareTaskInContainer(task, { repoPath });
    const creates = docker.calls.filter((c) => c[0] === "create").length;
    await coordinator.prepareTaskInContainer(taskService.get(task.id), { repoPath });
    expect(docker.calls.filter((c) => c[0] === "create").length).toBe(creates);
  });

  it("removes the container when the setup command fails", async () => {
    writeRepoConfig("container:\n  setup_command: exit 3\n");
    await git(repoPath, "add", ".");
    await git(repoPath, "commit", "-m", "config");
    await expect(coordinator.prepareTaskInContainer(task, { repoPath })).rejects.toBeInstanceOf(ContainerError);
    expect(containers.activeWorker(task.id)).toBeNull();
    expect(docker.containers.size).toBe(0);
    expect(events.listByTaskId(task.id).map((e) => e.event)).toContain("CONTAINER_REMOVED");
  });

  it("cleanup removes the container and the exchange files", async () => {
    await coordinator.prepareTaskInContainer(task, { repoPath });
    await coordinator.cleanup(task.id, "user", "task cancelled");
    expect(containers.activeWorker(task.id)).toBeNull();
    expect(docker.containers.size).toBe(0);
    expect(existsSync(join(exchangeRoot, task.id))).toBe(false);
  });
});
