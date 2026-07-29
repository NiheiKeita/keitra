import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const PathRuleSchema = z.object({
  pattern: z.string(),
  skills: z.array(z.string()).default([]),
});

const RepositoryConfigSchema = z.object({
  base_branch: z.string().default("main"),
  default_skills: z.array(z.string()).default([]),
  path_rules: z.array(PathRuleSchema).default([]),
});

export type RepositoryConfig = z.infer<typeof RepositoryConfigSchema>;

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
