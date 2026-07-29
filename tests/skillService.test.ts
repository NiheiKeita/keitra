import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type KeitraDatabase } from "../src/core/db/connection.js";
import { TaskRepository } from "../src/core/db/repositories/taskRepository.js";
import { EventRepository } from "../src/core/db/repositories/eventRepository.js";
import { SkillRepository } from "../src/core/db/repositories/skillRepository.js";
import { SkillService } from "../src/core/skills/skillService.js";

describe("SkillService", () => {
  let db: KeitraDatabase;
  let service: SkillService;
  let events: EventRepository;
  let taskId: string;
  let skillsDir: string;

  beforeEach(() => {
    db = openDatabase(":memory:");
    db.prepare(`INSERT INTO repositories (id, name, path) VALUES ('repo-1', 'demo', '/tmp/demo')`).run();
    taskId = new TaskRepository(db).create({ repositoryId: "repo-1", title: "A", description: "" }).id;
    events = new EventRepository(db);
    service = new SkillService(new SkillRepository(db), events);

    skillsDir = mkdtempSync(join(tmpdir(), "keitra-skillsvc-"));
    mkdirSync(join(skillsDir, "common"), { recursive: true });
    writeFileSync(
      join(skillsDir, "common", "ts-style.md"),
      "---\nname: ts-style\ndescription: TS conventions\n---\nUse strict types.",
    );
  });

  afterEach(() => {
    rmSync(skillsDir, { recursive: true, force: true });
  });

  it("syncs the catalog from disk", () => {
    service.syncCatalog(skillsDir);
    const catalog = service.listCatalog();
    expect(catalog).toEqual([
      { name: "ts-style", filePath: join(skillsDir, "common", "ts-style.md"), description: "TS conventions" },
    ]);
  });

  it("attaches a skill and records SKILL_ATTACHED", () => {
    service.syncCatalog(skillsDir);
    service.attach(taskId, "ts-style", { source: "user", reason: "requested", actor: "user" });
    expect(service.listActive(taskId).map((s) => s.skillName)).toEqual(["ts-style"]);
    expect(events.listByTaskId(taskId).some((e) => e.event === "SKILL_ATTACHED")).toBe(true);
  });

  it("detaches a skill, records SKILL_DETACHED, and excludes it from active list", () => {
    service.syncCatalog(skillsDir);
    service.attach(taskId, "ts-style", { source: "user", actor: "user" });
    const detached = service.detach(taskId, "ts-style", { actor: "user", reason: "no longer relevant" });
    expect(detached).not.toBeNull();
    expect(service.listActive(taskId)).toEqual([]);
    expect(events.listByTaskId(taskId).some((e) => e.event === "SKILL_DETACHED")).toBe(true);
  });

  it("detach returns null for a skill that was never attached", () => {
    expect(service.detach(taskId, "never-attached", { actor: "user" })).toBeNull();
  });

  it("preserves full attach/detach history", () => {
    service.syncCatalog(skillsDir);
    service.attach(taskId, "ts-style", { source: "user", actor: "user" });
    service.detach(taskId, "ts-style", { actor: "user" });
    const history = service.history(taskId);
    expect(history).toHaveLength(1);
    expect(history[0]!.detachedAt).not.toBeNull();
  });
});
