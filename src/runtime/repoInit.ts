import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Does a Docker daemon answer right now? */
export function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export function repositoryConfigTemplate(runtime: "host" | "container"): string {
  const lines = [
    "# Keitra settings for this repository. Every key is optional.",
    `runtime: ${runtime}`,
    "base_branch: main",
    "# test_command: npm test",
  ];
  if (runtime === "container") {
    lines.push(
      "container:",
      "  # setup_command: npm ci",
      "  network: default",
      "auto_retry:",
      "  max_attempts: 2",
      "review:",
      "  # claude-code, codex, copilot, gemini, or your own from ~/.keitra/config.yaml",
      "  reviewers: []",
      "publish:",
      "  # propose_pr: prepare a push and a PR and wait for your approval. none: keep results local.",
      "  mode: propose_pr",
      "  draft: true",
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Writes <repo>/.keitra/repository.yaml unless one is already there. */
export function writeRepositoryConfig(repoPath: string, runtime: "host" | "container"): { path: string; created: boolean } {
  const dir = join(repoPath, ".keitra");
  const path = join(dir, "repository.yaml");
  if (existsSync(path)) return { path, created: false };
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, repositoryConfigTemplate(runtime), { flag: "wx" });
  return { path, created: true };
}
