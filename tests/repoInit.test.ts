import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeRepositoryConfig } from "../src/runtime/repoInit.js";
import { loadRepositoryConfig } from "../src/core/config/repositoryConfig.js";

describe("keitra init --repo", () => {
  let repo: string;
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "keitra-repoinit-"));
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("writes a config that loads with the chosen runtime", () => {
    expect(writeRepositoryConfig(repo, "container").created).toBe(true);
    const config = loadRepositoryConfig(repo);
    expect(config.runtime).toBe("container");
    expect(config.publish.mode).toBe("propose_pr");
    expect(config.auto_retry.max_attempts).toBe(2);
  });

  it("host config loads too", () => {
    writeRepositoryConfig(repo, "host");
    expect(loadRepositoryConfig(repo).runtime).toBe("host");
  });

  it("never overwrites an existing config", () => {
    mkdirSync(join(repo, ".keitra"));
    writeFileSync(join(repo, ".keitra", "repository.yaml"), "runtime: host\n");
    expect(writeRepositoryConfig(repo, "container").created).toBe(false);
    expect(readFileSync(join(repo, ".keitra", "repository.yaml"), "utf8")).toBe("runtime: host\n");
  });
});
