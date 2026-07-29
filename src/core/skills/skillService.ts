import type { SkillRepository } from "../db/repositories/skillRepository.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import type { Skill, SkillSource, TaskSkill } from "../domain/skill.js";
import { loadSkills } from "./skillLoader.js";

export class SkillService {
  constructor(
    private readonly skills: SkillRepository,
    private readonly events: EventRepository,
  ) {}

  /** Loads every skill under `skillsDir` and (re)registers it in the catalog. */
  syncCatalog(skillsDir: string): Skill[] {
    const loaded = loadSkills(skillsDir);
    for (const skill of loaded) {
      this.skills.upsert({
        name: skill.name,
        filePath: skill.filePath,
        description: skill.meta.description ?? "",
      });
    }
    return loaded;
  }

  listCatalog(): { name: string; filePath: string; description: string }[] {
    return this.skills.list();
  }

  attach(
    taskId: string,
    skillName: string,
    opts: { source: SkillSource; reason?: string; actor: string },
  ): TaskSkill {
    const attached = this.skills.attach(taskId, skillName, opts.source, opts.reason ?? null);
    this.events.append({
      event: "SKILL_ATTACHED",
      taskId,
      actor: opts.actor,
      target: skillName,
      data: { source: opts.source, reason: opts.reason },
    });
    return attached;
  }

  detach(taskId: string, skillName: string, opts: { actor: string; reason?: string }): TaskSkill | null {
    const detached = this.skills.detach(taskId, skillName);
    if (!detached) return null;
    this.events.append({
      event: "SKILL_DETACHED",
      taskId,
      actor: opts.actor,
      target: skillName,
      data: { reason: opts.reason },
    });
    return detached;
  }

  listActive(taskId: string): TaskSkill[] {
    return this.skills.listActiveForTask(taskId);
  }

  history(taskId: string): TaskSkill[] {
    return this.skills.history(taskId);
  }
}
