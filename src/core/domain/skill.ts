export interface SkillMeta {
  name: string;
  description: string;
  pathRules?: string[];
  [key: string]: unknown;
}

export interface Skill {
  name: string;
  filePath: string;
  meta: SkillMeta;
  body: string;
}

export type SkillSource = "user" | "repository_default" | "path_rule" | "secretary";

export interface TaskSkill {
  taskId: string;
  skillName: string;
  source: SkillSource;
  reason: string | null;
  attachedAt: string;
  detachedAt: string | null;
}
