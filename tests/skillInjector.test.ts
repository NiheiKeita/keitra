import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { injectSkills, removeInjectedSkill } from "../src/core/skills/skillInjector.js";
import type { Task } from "../src/core/domain/task.js";
import type { Skill } from "../src/core/domain/skill.js";

const baseTask: Task = {
  id: "task-1",
  repositoryId: "repo-1",
  title: "Fix login bug",
  description: "SSO is broken",
  status: "QUEUED",
  waitingKind: null,
  priority: "normal",
  agent: "claude-code",
  branchName: "keitra/task-1-fix-login-bug",
  worktreePath: null,
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("injectSkills", () => {
  let worktreePath: string;

  beforeEach(() => {
    worktreePath = mkdtempSync(join(tmpdir(), "keitra-inject-"));
  });

  afterEach(() => {
    rmSync(worktreePath, { recursive: true, force: true });
  });

  it("writes task.md, runtime-instructions.md, and per-skill files", () => {
    const skills: Skill[] = [
      { name: "ts-style", filePath: "/x/ts-style.md", meta: { name: "ts-style", description: "" }, body: "Use strict types." },
    ];
    injectSkills(worktreePath, baseTask, skills);

    const taskMd = readFileSync(join(worktreePath, ".keitra", "task.md"), "utf-8");
    expect(taskMd).toContain("Fix login bug");
    expect(taskMd).toContain("SSO is broken");
    expect(taskMd).toContain("ts-style");

    const runtime = readFileSync(join(worktreePath, ".keitra", "runtime-instructions.md"), "utf-8");
    expect(runtime).toContain("no additional constraints");

    const skillFile = readFileSync(join(worktreePath, ".keitra", "skills", "ts-style.md"), "utf-8");
    expect(skillFile).toContain("Use strict types.");
  });

  it("clears previously injected skills that are no longer attached", () => {
    const skillA: Skill = { name: "a", filePath: "/x/a.md", meta: { name: "a", description: "" }, body: "A" };
    const skillB: Skill = { name: "b", filePath: "/x/b.md", meta: { name: "b", description: "" }, body: "B" };
    injectSkills(worktreePath, baseTask, [skillA, skillB]);
    injectSkills(worktreePath, baseTask, [skillA]);

    expect(readFileSync(join(worktreePath, ".keitra", "skills", "a.md"), "utf-8")).toContain("A");
    expect(() => readFileSync(join(worktreePath, ".keitra", "skills", "b.md"), "utf-8")).toThrow();
  });

  it("removeInjectedSkill deletes a single skill file", () => {
    const skillA: Skill = { name: "a", filePath: "/x/a.md", meta: { name: "a", description: "" }, body: "A" };
    injectSkills(worktreePath, baseTask, [skillA]);
    removeInjectedSkill(worktreePath, "a");
    expect(() => readFileSync(join(worktreePath, ".keitra", "skills", "a.md"), "utf-8")).toThrow();
  });
});
