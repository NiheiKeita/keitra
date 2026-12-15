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
      runtime: "host",
      container: { image: null, setup_command: null, network: "default", memory: null, cpus: null },
      auto_retry: { max_attempts: 2 },
      review: { reviewers: [], max_rounds: 1, block_on: "must" },
      publish: { mode: "propose_pr", draft: true, remote: "origin" },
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

  it("defaults to the host runtime", () => {
    const config = loadRepositoryConfig(repoPath);
    expect(config.runtime).toBe("host");
    expect(config.container.network).toBe("default");
  });

  it("loads the container runtime settings", () => {
    mkdirSync(join(repoPath, ".keitra"), { recursive: true });
    writeFileSync(
      join(repoPath, ".keitra", "repository.yaml"),
      ["runtime: container", "container:", "  setup_command: npm ci", "  network: none"].join("\n"),
    );
    const config = loadRepositoryConfig(repoPath);
    expect(config.runtime).toBe("container");
    expect(config.container.setup_command).toBe("npm ci");
    expect(config.container.network).toBe("none");
    expect(config.container.image).toBeNull();
  });
});
