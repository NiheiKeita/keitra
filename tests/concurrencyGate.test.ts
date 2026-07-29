import { beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { SessionRepository } from "../src/core/db/repositories/sessionRepository.js";
import { ConcurrencyGate } from "../src/core/concurrency/concurrencyGate.js";
import { defaultConfig, type KeitraConfig } from "../src/core/config/configLoader.js";

describe("ConcurrencyGate", () => {
  let db: KeitraDatabase;
  let sessions: SessionRepository;
  let config: KeitraConfig;
  let repoAId: string;
  let repoBId: string;

  beforeEach(() => {
    db = openDatabase(":memory:");
    db.prepare(`INSERT INTO repositories (id, name, path) VALUES ('repo-a', 'a', '/tmp/a')`).run();
    db.prepare(`INSERT INTO repositories (id, name, path) VALUES ('repo-b', 'b', '/tmp/b')`).run();
    repoAId = "repo-a";
    repoBId = "repo-b";
    sessions = new SessionRepository(db);
    config = { ...defaultConfig("/tmp/keitra-data"), max_running_agents: 3, max_strong_models: 3, max_tasks_per_repository: 2 };
  });

  function makeRunningSession(repositoryId: string): void {
    const taskId = new TaskRepository(db).create({ repositoryId, title: "t", description: "" }).id;
    sessions.create({ taskId, agent: "claude-code" });
  }

  it("allows starting when under every limit", () => {
    const gate = new ConcurrencyGate(sessions, config);
    expect(gate.check(repoAId)).toEqual({ allowed: true });
  });

  it("denies when max_running_agents is reached, across repositories", () => {
    config.max_running_agents = 2;
    makeRunningSession(repoAId);
    makeRunningSession(repoBId);
    const gate = new ConcurrencyGate(sessions, config);
    const decision = gate.check(repoAId);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/max_running_agents/);
  });

  it("denies when max_tasks_per_repository is reached for that repo, even if the global limit isn't", () => {
    config.max_running_agents = 10;
    config.max_tasks_per_repository = 1;
    makeRunningSession(repoAId);
    const gate = new ConcurrencyGate(sessions, config);
    expect(gate.check(repoAId).allowed).toBe(false);
    // A different repository is unaffected.
    expect(gate.check(repoBId).allowed).toBe(true);
  });

  it("stopped sessions do not count against any limit", () => {
    config.max_running_agents = 1;
    const taskId = new TaskRepository(db).create({ repositoryId: repoAId, title: "t", description: "" }).id;
    const session = sessions.create({ taskId, agent: "claude-code" });
    sessions.updateStatus(session.id, "stopped");
    const gate = new ConcurrencyGate(sessions, config);
    expect(gate.check(repoAId).allowed).toBe(true);
  });
});
