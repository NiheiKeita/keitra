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

const RepositoryConfigSchema = z.object({
  /**
   * Where the working agent runs. "host" (default) keeps the original git
   * worktree behaviour; "container" runs it in a per-task Docker container
   * and has Keitra verify and publish the result from the outside.
   */
  runtime: z.enum(["host", "container"]).default("host"),
  container: RepositoryContainerSchema.default(() => RepositoryContainerSchema.parse({})),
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
