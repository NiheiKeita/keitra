import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";

const ConfigSchema = z.object({
  data_dir: z.string(),
  worktree_root: z.string(),
  branch_prefix: z.string().default("keitra"),
  max_running_agents: z.number().int().positive().default(3),
  max_strong_models: z.number().int().positive().default(1),
  max_tasks_per_repository: z.number().int().positive().default(2),
});

export type KeitraConfig = z.infer<typeof ConfigSchema>;

export function defaultConfig(dataDir: string): KeitraConfig {
  return ConfigSchema.parse({
    data_dir: dataDir,
    worktree_root: `${dataDir}/worktrees`,
    branch_prefix: "keitra",
    max_running_agents: 3,
    max_strong_models: 1,
    max_tasks_per_repository: 2,
  });
}

export function loadConfig(configPath: string, dataDir: string): KeitraConfig {
  if (!existsSync(configPath)) {
    return defaultConfig(dataDir);
  }
  const raw = parse(readFileSync(configPath, "utf-8"));
  return ConfigSchema.parse(raw ?? {});
}

export function writeDefaultConfig(configPath: string, dataDir: string): KeitraConfig {
  mkdirSync(dirname(configPath), { recursive: true });
  const config = defaultConfig(dataDir);
  if (!existsSync(configPath)) {
    writeFileSync(configPath, stringify(config), "utf-8");
  }
  return config;
}
