import type { KeitraDatabase } from "../connection.js";
import type { Skill, SkillSource, TaskSkill } from "../../domain/skill.js";

interface TaskSkillRow {
  task_id: string;
  skill_name: string;
  source: string;
  reason: string | null;
  attached_at: string;
  detached_at: string | null;
}

function toTaskSkill(row: TaskSkillRow): TaskSkill {
  return {
    taskId: row.task_id,
    skillName: row.skill_name,
    source: row.source as SkillSource,
    reason: row.reason,
    attachedAt: row.attached_at,
    detachedAt: row.detached_at,
  };
}

export class SkillRepository {
  constructor(private readonly db: KeitraDatabase) {}

  /** Registers (or updates the description of) a skill in the catalog. */
  upsert(skill: Pick<Skill, "name" | "filePath"> & { description: string }): void {
    this.db
      .prepare(
        `INSERT INTO skills (name, file_path, description) VALUES (@name, @filePath, @description)
         ON CONFLICT(name) DO UPDATE SET file_path = excluded.file_path, description = excluded.description`,
      )
      .run(skill);
  }

  list(): { name: string; filePath: string; description: string }[] {
    return this.db
      .prepare(`SELECT name, file_path as filePath, description FROM skills ORDER BY name`)
      .all() as { name: string; filePath: string; description: string }[];
  }

  attach(taskId: string, skillName: string, source: SkillSource, reason: string | null): TaskSkill {
    this.db
      .prepare(
        `INSERT INTO task_skills (task_id, skill_name, source, reason) VALUES (@taskId, @skillName, @source, @reason)`,
      )
      .run({ taskId, skillName, source, reason });
    const row = this.db
      .prepare(
        `SELECT * FROM task_skills WHERE task_id = ? AND skill_name = ? ORDER BY attached_at DESC LIMIT 1`,
      )
      .get(taskId, skillName) as TaskSkillRow;
    return toTaskSkill(row);
  }

  /** Marks the most recent active attachment of `skillName` on `taskId` as detached. */
  detach(taskId: string, skillName: string): TaskSkill | null {
    const active = this.db
      .prepare(
        `SELECT * FROM task_skills WHERE task_id = ? AND skill_name = ? AND detached_at IS NULL
         ORDER BY attached_at DESC LIMIT 1`,
      )
      .get(taskId, skillName) as TaskSkillRow | undefined;
    if (!active) return null;
    this.db
      .prepare(
        `UPDATE task_skills SET detached_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE task_id = @taskId AND skill_name = @skillName AND attached_at = @attachedAt`,
      )
      .run({ taskId, skillName, attachedAt: active.attached_at });
    return toTaskSkill({ ...active, detached_at: new Date().toISOString() });
  }

  listActiveForTask(taskId: string): TaskSkill[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM task_skills WHERE task_id = ? AND detached_at IS NULL ORDER BY attached_at ASC`,
      )
      .all(taskId) as TaskSkillRow[];
    return rows.map(toTaskSkill);
  }

  history(taskId: string): TaskSkill[] {
    const rows = this.db
      .prepare(`SELECT * FROM task_skills WHERE task_id = ? ORDER BY attached_at ASC`)
      .all(taskId) as TaskSkillRow[];
    return rows.map(toTaskSkill);
  }
}
