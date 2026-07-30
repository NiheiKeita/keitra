import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";

describe("TaskRepository", () => {
  let db: KeitraDatabase;
  let repo: TaskRepository;

  beforeEach(() => {
    db = openDatabase(":memory:");
    db.prepare(
      `INSERT INTO repositories (id, name, path) VALUES ('repo-1', 'demo', '/tmp/demo')`,
    ).run();
    repo = new TaskRepository(db);
  });

  it("creates a task with defaults", () => {
    const task = repo.create({
      repositoryId: "repo-1",
      title: "Fix bug",
      description: "Fix the thing",
    });
    expect(task.status).toBe("QUEUED");
    expect(task.priority).toBe("normal");
    expect(task.agent).toBe("claude-code");
    expect(task.id).toBeTruthy();
  });

  it("lists created tasks", () => {
    repo.create({ repositoryId: "repo-1", title: "A", description: "" });
    repo.create({ repositoryId: "repo-1", title: "B", description: "" });
    expect(repo.list()).toHaveLength(2);
  });

  it("hides archived tasks from the default list", () => {
    const archived = repo.create({ repositoryId: "repo-1", title: "A", description: "" });
    repo.create({ repositoryId: "repo-1", title: "B", description: "" });

    repo.archive(archived.id);

    expect(repo.list().map((task) => task.title)).toEqual(["B"]);
    expect(repo.listArchived().map((task) => task.title)).toEqual(["A"]);
  });

  it("updates status and priority", () => {
    const task = repo.create({ repositoryId: "repo-1", title: "A", description: "" });
    const updated = repo.updateStatus(task.id, "ANALYZING");
    expect(updated.status).toBe("ANALYZING");
    const reprioritized = repo.updatePriority(task.id, "urgent");
    expect(reprioritized.priority).toBe("urgent");
  });

  it("throws for unknown task ids", () => {
    expect(() => repo.getById("does-not-exist")).toThrow();
  });
});
