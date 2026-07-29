import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadSkills, parseSkillFile } from "../src/core/skills/skillLoader.js";

describe("parseSkillFile", () => {
  it("parses frontmatter and body", () => {
    const skill = parseSkillFile(
      "/tmp/x.md",
      ["---", "name: demo", "description: a demo skill", "---", "", "# Body", "content"].join("\n"),
    );
    expect(skill.name).toBe("demo");
    expect(skill.meta.description).toBe("a demo skill");
    expect(skill.body).toBe("# Body\ncontent");
  });

  it("throws when frontmatter is missing", () => {
    expect(() => parseSkillFile("/tmp/x.md", "no frontmatter here")).toThrow(/frontmatter/);
  });

  it("throws when name is missing", () => {
    expect(() => parseSkillFile("/tmp/x.md", "---\ndescription: x\n---\nbody")).toThrow(/name/);
  });
});

describe("loadSkills", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "keitra-skills-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("recursively loads skills from nested directories", () => {
    mkdirSync(join(dir, "common"), { recursive: true });
    writeFileSync(
      join(dir, "common", "a.md"),
      "---\nname: a\ndescription: skill a\n---\nbody a",
    );
    mkdirSync(join(dir, "projects", "foo"), { recursive: true });
    writeFileSync(
      join(dir, "projects", "foo", "b.md"),
      "---\nname: b\ndescription: skill b\n---\nbody b",
    );

    const skills = loadSkills(dir);
    expect(skills.map((s) => s.name).sort()).toEqual(["a", "b"]);
  });
});
