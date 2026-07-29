import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadRepositoryConfig } from "../src/core/config/repositoryConfig.js";

describe("loadRepositoryConfig", () => {
  let repoPath: string;

  beforeEach(() => {
    repoPath = mkdtempSync(join(tmpdir(), "keitra-repoconfig-"));
  });

  afterEach(() => {
    rmSync(repoPath, { recursive: true, force: true });
  });

  it("falls back to defaults when no .keitra/repository.yaml exists", () => {
    const config = loadRepositoryConfig(repoPath);
    expect(config).toEqual({
      base_branch: "main",
      default_skills: [],
      path_rules: [],
      test_command: null,
      forbidden_paths: [],
    });
  });

  it("loads base_branch, default_skills and path_rules from YAML", () => {
    mkdirSync(join(repoPath, ".keitra"), { recursive: true });
    writeFileSync(
      join(repoPath, ".keitra", "repository.yaml"),
      [
        "base_branch: develop",
        "default_skills: [ts-style]",
        "path_rules:",
        "  - pattern: 'src/**'",
        "    skills: [strict-types]",
      ].join("\n"),
    );
    const config = loadRepositoryConfig(repoPath);
    expect(config.base_branch).toBe("develop");
    expect(config.default_skills).toEqual(["ts-style"]);
    expect(config.path_rules).toEqual([{ pattern: "src/**", skills: ["strict-types"] }]);
  });
});
