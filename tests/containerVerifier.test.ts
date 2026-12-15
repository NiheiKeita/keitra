import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { EventRepository } from "../src/core/db/repositories/eventRepository.js";
import { ContainerRepository } from "../src/core/db/repositories/containerRepository.js";
import { CommandRepository } from "../src/core/db/repositories/commandRepository.js";
import { TaskService } from "../src/core/tasks/taskService.js";
import { defaultConfig } from "../src/core/config/configLoader.js";
import { loadRepositoryConfig } from "../src/core/config/repositoryConfig.js";
import { ContainerRuntime } from "../src/core/container/containerRuntime.js";
import { WorkspaceExchange } from "../src/core/container/workspaceExchange.js";
import { TaskContainerCoordinator } from "../src/core/container/taskContainerCoordinator.js";
import { ContainerVerifier, isRetriable } from "../src/core/container/containerVerifier.js";
import type { Task } from "../src/core/domain/task.js";
import { LocalDocker } from "./helpers/localDocker.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

describe("ContainerVerifier", () => {
  let db: KeitraDatabase;
  let root: string;
  let repoPath: string;
  let workerWs: string;
  let verifyWs: string;
  let events: EventRepository;
  let containers: ContainerRepository;
  let docker: LocalDocker;
  let task: Task;
  let coordinator: TaskContainerCoordinator;
  let verifier: ContainerVerifier;

  async function setUp(repoYaml: string): Promise<void> {
    mkdirSync(join(repoPath, ".keitra"), { recursive: true });
    writeFileSync(join(repoPath, ".keitra", "repository.yaml"), repoYaml);
    await git(repoPath, "add", ".");
    await git(repoPath, "commit", "-m", "init");
    await coordinator.prepareTaskInContainer(task, { repoPath });
  }

  async function workerCommits(file: string, content: string): Promise<void> {
    writeFileSync(join(workerWs, file), content);
    await git(workerWs, "add", file);
    await git(workerWs, "commit", "-m", `change ${file}`);
  }

  beforeEach(async () => {
    db = openDatabase(":memory:");
    db.prepare(`INSERT INTO repositories (id, name, path) VALUES ('repo-1', 'demo', '/tmp/demo')`).run();
    root = mkdtempSync(join(tmpdir(), "keitra-verifier-"));
    repoPath = join(root, "repo");
    workerWs = join(root, "worker");
    verifyWs = join(root, "verify");
    mkdirSync(repoPath);
    await git(repoPath, "init", "-b", "main");
    await git(repoPath, "config", "user.email", "test@example.com");
    await git(repoPath, "config", "user.name", "Test");
    writeFileSync(join(repoPath, "README.md"), "hello\n");

    const tasks = new TaskRepository(db);
    events = new EventRepository(db);
    containers = new ContainerRepository(db);
    const taskService = new TaskService(tasks, events);
    task = taskService.create({ repositoryId: "repo-1", title: "Fix login", description: "" });
    const exchangeRoot = join(root, "exchange");
    docker = new LocalDocker((container) => ({
      "/workspace": container.startsWith("keitra-verify-") ? verifyWs : workerWs,
      "/in": join(exchangeRoot, task.id, "in"),
      "/out": join(exchangeRoot, task.id, "out"),
    }));
    const runtime = new ContainerRuntime(docker);
    const exchange = new WorkspaceExchange(runtime, exchangeRoot);
    const config = defaultConfig(join(root, "data"));
    coordinator = new TaskContainerCoordinator(taskService, tasks, events, containers, runtime, exchange, config);
    verifier = new ContainerVerifier(runtime, exchange, containers, events, new CommandRepository(db), config);
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("imports the worker's commits and reruns the tests offline in a fresh container", async () => {
    await setUp("runtime: container\ntest_command: test -f fix.txt\n");
    await workerCommits("fix.txt", "fixed\n");

    const report = await verifier.verify(task, repoPath, loadRepositoryConfig(repoPath));
    if (report.kind !== "verified") throw new Error(`expected verified, got ${report.kind}`);
    expect(report.changedFiles).toEqual(["fix.txt"]);
    expect(report.test?.passed).toBe(true);
    expect(await git(repoPath, "show", `${report.ref}:fix.txt`)).toBe("fixed");

    // The network is cut before the test command runs, and the verify container is gone afterwards.
    const disconnect = docker.calls.findIndex((c) => c[0] === "network" && c[1] === "disconnect");
    const testRun = docker.calls.findIndex((c) => c.includes("test -f fix.txt"));
    expect(disconnect).toBeGreaterThan(-1);
    expect(disconnect).toBeLessThan(testRun);
    expect([...docker.containers]).toEqual([`keitra-task-${task.id}`]);
    expect(events.listByTaskId(task.id).map((e) => e.event)).toEqual(
      expect.arrayContaining(["BUNDLE_IMPORTED", "TEST_RESULT_RECORDED", "VERIFICATION_RESULT"]),
    );
  });

  it("reports a failing test with its output, as something the worker can retry", async () => {
    await setUp("runtime: container\ntest_command: \"echo 'boom: expected 2' && exit 4\"\n");
    await workerCommits("fix.txt", "fixed\n");
    const report = await verifier.verify(task, repoPath, loadRepositoryConfig(repoPath));
    if (report.kind !== "verified") throw new Error(`expected verified, got ${report.kind}`);
    expect(report.test).toMatchObject({ passed: false, exitCode: 4 });
    expect(report.test?.outputTail).toContain("boom: expected 2");
    expect(isRetriable(report)).toBe(true);
  });

  it("flags forbidden files and does not bother running the tests", async () => {
    await setUp("runtime: container\ntest_command: exit 0\nforbidden_paths:\n  - secrets/**\n");
    mkdirSync(join(workerWs, "secrets"));
    await workerCommits("secrets/key.txt", "nope\n");
    const report = await verifier.verify(task, repoPath, loadRepositoryConfig(repoPath));
    if (report.kind !== "verified") throw new Error(`expected verified, got ${report.kind}`);
    expect(report.forbiddenFilesChanged).toEqual(["secrets/key.txt"]);
    expect(report.test).toBeNull();
    expect(isRetriable(report)).toBe(false);
  });

  it("reports uncommitted work instead of guessing", async () => {
    await setUp("runtime: container\n");
    writeFileSync(join(workerWs, "draft.txt"), "wip\n");
    const report = await verifier.verify(task, repoPath, loadRepositoryConfig(repoPath));
    expect(report).toEqual({ kind: "uncommitted", files: ["draft.txt"] });
    expect(isRetriable(report)).toBe(true);
  });
});
