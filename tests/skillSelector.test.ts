import { describe, expect, it } from "vitest";
import { selectSkills } from "../src/core/skills/skillSelector.js";
import { defaultRepositoryConfig } from "../src/core/config/repositoryConfig.js";

describe("selectSkills", () => {
  it("includes explicit, repository default, and path_rule matches without duplicates", () => {
    const result = selectSkills({
      explicit: ["explicit-skill"],
      repositoryConfig: {
        ...defaultRepositoryConfig(),
        base_branch: "main",
        default_skills: ["explicit-skill", "repo-default-skill"],
        path_rules: [{ pattern: "src/**/*.ts", skills: ["ts-style", "explicit-skill"] }],
        test_command: null,
        forbidden_paths: [],
      },
      changedFiles: ["src/index.ts"],
    });

    expect(result.map((r) => r.skillName)).toEqual([
      "explicit-skill",
      "repo-default-skill",
      "ts-style",
    ]);
    expect(result.find((r) => r.skillName === "explicit-skill")!.source).toBe("user");
    expect(result.find((r) => r.skillName === "repo-default-skill")!.source).toBe(
      "repository_default",
    );
    expect(result.find((r) => r.skillName === "ts-style")!.source).toBe("path_rule");
  });

  it("does not apply path_rules when no changed file matches", () => {
    const result = selectSkills({
      repositoryConfig: {
        ...defaultRepositoryConfig(),
        base_branch: "main",
        default_skills: [],
        path_rules: [{ pattern: "docs/**", skills: ["docs-style"] }],
        test_command: null,
        forbidden_paths: [],
      },
      changedFiles: ["src/index.ts"],
    });
    expect(result).toEqual([]);
  });
});
