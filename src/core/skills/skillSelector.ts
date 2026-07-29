import { minimatch } from "minimatch";
import type { RepositoryConfig } from "../config/repositoryConfig.js";
import type { SkillSource } from "../domain/skill.js";

export interface SelectedSkill {
  skillName: string;
  source: SkillSource;
  reason: string;
}

export interface SkillSelectionInput {
  /** Skill names the user explicitly asked for. */
  explicit?: string[];
  repositoryConfig: RepositoryConfig;
  /** Files the task is expected to touch (or has touched), used to match path_rules. */
  changedFiles?: string[];
}

/**
 * Determines which skills apply to a task, in priority order:
 * 1. explicit user selection
 * 2. the repository's default_skills
 * 3. path_rules matched against changedFiles
 *
 * (Secretary-driven selection is layered on top of this in Phase 6.)
 * A skill already selected by a higher-priority source is not duplicated.
 */
export function selectSkills(input: SkillSelectionInput): SelectedSkill[] {
  const selected: SelectedSkill[] = [];
  const seen = new Set<string>();

  for (const name of input.explicit ?? []) {
    if (seen.has(name)) continue;
    seen.add(name);
    selected.push({ skillName: name, source: "user", reason: "explicitly requested by user" });
  }

  for (const name of input.repositoryConfig.default_skills) {
    if (seen.has(name)) continue;
    seen.add(name);
    selected.push({
      skillName: name,
      source: "repository_default",
      reason: "listed in repository default_skills",
    });
  }

  const changedFiles = input.changedFiles ?? [];
  for (const rule of input.repositoryConfig.path_rules) {
    const matchesRule = changedFiles.some((file) => minimatch(file, rule.pattern));
    if (!matchesRule) continue;
    for (const name of rule.skills) {
      if (seen.has(name)) continue;
      seen.add(name);
      selected.push({
        skillName: name,
        source: "path_rule",
        reason: `matched path_rule pattern '${rule.pattern}'`,
      });
    }
  }

  return selected;
}
