import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const PathRuleSchema = z.object({
  pattern: z.string(),
  skills: z.array(z.string()).default([]),
});

const RepositoryContainerSchema = z.object({
  /** Worker image; null means the global config's container.default_image. */
  image: z.string().nullable().default(null),
  /** Run once inside the container right after the workspace is cloned (e.g. "npm ci"). */
  setup_command: z.string().nullable().default(null),
  /** "default" allows network access (installing deps); "none" cuts it off entirely. */
  network: z.enum(["default", "none"]).default("default"),
  memory: z.string().nullable().default(null),
  cpus: z.number().positive().nullable().default(null),
});

export type RepositoryContainerConfig = z.infer<typeof RepositoryContainerSchema>;

const AutoRetrySchema = z.object({
  /**
   * When the outer verification fails in a way the worker can fix (tests
   * fail, work left uncommitted), send it the log and let it try again,
   * up to this many extra turns. 0 turns it off. runtime: container only.
   */
  max_attempts: z.number().int().min(0).max(5).default(2),
});

const ReviewSchema = z.object({
  /**
   * Who reviews a verified result before it's reported, by name: built-ins
   * are claude-code, codex, copilot and gemini, and the user's config can
   * add more. Empty turns review off.
   */
  reviewers: z.array(z.string()).default([]),
  /** How many times review findings may send the work back to the worker. */
  max_rounds: z.number().int().min(0).max(3).default(1),
  /** Which findings send the work back: only "must", or "should" as well. */
  block_on: z.enum(["must", "should"]).default("must"),
});

const PublishSchema = z.object({
  /**
   * What Keitra does with a verified result that has commits. "propose_pr"
   * prepares a push and a pull request and waits for the user's approval
   * (`keitra outbound:approve` or the TUI); "none" keeps it local.
   * runtime: container only.
   */
  mode: z.enum(["propose_pr", "none"]).default("propose_pr"),
  draft: z.boolean().default(true),
  remote: z.string().regex(/^[A-Za-z0-9._-]+$/).default("origin"),
});

const RepositoryConfigSchema = z.object({
  /**
   * Where the working agent runs. "host" (default) keeps the original git
   * worktree behaviour; "container" runs it in a per-task Docker container
   * and has Keitra verify and publish the result from the outside.
   */
  runtime: z.enum(["host", "container"]).default("host"),
  container: RepositoryContainerSchema.default(() => RepositoryContainerSchema.parse({})),
  auto_retry: AutoRetrySchema.default(() => AutoRetrySchema.parse({})),
  review: ReviewSchema.default(() => ReviewSchema.parse({})),
  publish: PublishSchema.default(() => PublishSchema.parse({})),
  base_branch: z.string().default("main"),
  default_skills: z.array(z.string()).default([]),
  path_rules: z.array(PathRuleSchema).default([]),
  /** Run in the worktree after the agent's turn ends; a non-zero exit fails the task. */
  test_command: z.string().nullable().default(null),
  /** Glob patterns; the task fails if the agent changed any matching file. */
  forbidden_paths: z.array(z.string()).default([]),
});

export type RepositoryConfig = z.infer<typeof RepositoryConfigSchema>;

export function defaultRepositoryConfig(): RepositoryConfig {
  return RepositoryConfigSchema.parse({});
}

const CONFIG_RELATIVE_PATH = join(".keitra", "repository.yaml");

/** Loads `<repoPath>/.keitra/repository.yaml`, falling back to defaults if absent. */
export function loadRepositoryConfig(repoPath: string): RepositoryConfig {
  const configPath = join(repoPath, CONFIG_RELATIVE_PATH);
  if (!existsSync(configPath)) {
    return RepositoryConfigSchema.parse({});
  }
  const raw = parse(readFileSync(configPath, "utf-8"));
  return RepositoryConfigSchema.parse(raw ?? {});
}
