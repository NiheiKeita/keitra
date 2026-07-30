import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { EventRepository } from "../src/core/db/repositories/eventRepository.js";
import { TaskService } from "../src/core/tasks/taskService.js";
import { TaskWorktreeCoordinator } from "../src/core/git/taskWorktreeCoordinator.js";
import { defaultConfig } from "../src/core/config/configLoader.js";

const execFileAsync = promisify(execFile);

describe("TaskWorktreeCoordinator", () => {
  let db: KeitraDatabase;
  let repoPath: string;
  let dataDir: string;
  let coordinator: TaskWorktreeCoordinator;
  let events: EventRepository;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    db.prepare(`INSERT INTO repositories (id, name, path) VALUES ('repo-1', 'demo', '/tmp/demo')`).run();

    repoPath = mkdtempSync(join(tmpdir(), "keitra-coord-repo-"));
    dataDir = mkdtempSync(join(tmpdir(), "keitra-coord-data-"));
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoPath });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoPath });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoPath });
    writeFileSync(join(repoPath, "README.md"), "hello\n");
    await execFileAsync("git", ["add", "."], { cwd: repoPath });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoPath });

    const tasks = new TaskRepository(db);
    events = new EventRepository(db);
    const taskService = new TaskService(tasks, events);
    coordinator = new TaskWorktreeCoordinator(taskService, tasks, events, defaultConfig(dataDir));
  });

  afterEach(() => {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("creates a branch + worktree when a task is created, and records WORKTREE_CREATED", async () => {
    const task = await coordinator.createTaskWithWorktree({
      repositoryId: "repo-1",
      title: "Fix login bug",
      description: "",
      repoPath,
    });

    expect(task.branchName).toMatch(/^keitra\/task-.+-fix-login-bug$/);
    expect(task.worktreePath).toBeTruthy();
    expect(existsSync(task.worktreePath!)).toBe(true);

    const eventTypes = events.listByTaskId(task.id).map((e) => e.event);
    expect(eventTypes).toContain("WORKTREE_CREATED");
  });

  it("removes the worktree and clears branch/worktree fields on cancel", async () => {
    const task = await coordinator.createTaskWithWorktree({
      repositoryId: "repo-1",
      title: "Fix login bug",
      description: "",
      repoPath,
    });
    const worktreePath = task.worktreePath!;

    const cancelled = await coordinator.cancelAndCleanup(task.id, repoPath, { actor: "user" });
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.worktreePath).toBeNull();
    expect(cancelled.branchName).toBeNull();
    expect(existsSync(worktreePath)).toBe(false);

    const eventTypes = events.listByTaskId(task.id).map((e) => e.event);
    expect(eventTypes).toContain("WORKTREE_REMOVED");
  });

  it("archives a task and removes its worktree", async () => {
    const task = await coordinator.createTaskWithWorktree({
      repositoryId: "repo-1",
      title: "Archive cleanup",
      description: "",
      repoPath,
    });
    const worktreePath = task.worktreePath!;

    const archived = await coordinator.archiveAndCleanup(task.id, repoPath, {
      actor: "user",
      force: true,
    });

    expect(archived.archivedAt).toBeTruthy();
    expect(archived.worktreePath).toBeNull();
    expect(archived.branchName).toBeNull();
    expect(existsSync(worktreePath)).toBe(false);

    const eventTypes = events.listByTaskId(task.id).map((e) => e.event);
    expect(eventTypes).toContain("TASK_ARCHIVED");
    expect(eventTypes).toContain("WORKTREE_REMOVED");
  });
});
