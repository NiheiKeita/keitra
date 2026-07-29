import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "../domain/task.js";
import type { Skill } from "../domain/skill.js";

export interface RuntimeInstructions {
  constraints: string[];
}

function renderTaskMarkdown(task: Task, skillNames: string[]): string {
  return [
    `# Task: ${task.title}`,
    "",
    `- id: ${task.id}`,
    `- status: ${task.status}`,
    `- priority: ${task.priority}`,
    `- branch: ${task.branchName ?? "(none)"}`,
    `- skills: ${skillNames.length ? skillNames.join(", ") : "(none)"}`,
    "",
    "## Description",
    "",
    task.description || "(no description provided)",
    "",
  ].join("\n");
}

function renderRuntimeInstructions(instructions: RuntimeInstructions): string {
  const lines = ["# Runtime constraints", ""];
  if (instructions.constraints.length === 0) {
    lines.push("(no additional constraints)");
  } else {
    for (const constraint of instructions.constraints) {
      lines.push(`- ${constraint}`);
    }
  }
  return lines.join("\n") + "\n";
}

/**
 * Materializes `<worktreePath>/.keitra/{task.md,runtime-instructions.md,skills/*.md}`
 * so the agent working in that worktree can read the full picture of the
 * task and the skills currently attached to it.
 */
export function injectSkills(
  worktreePath: string,
  task: Task,
  skills: Skill[],
  runtimeInstructions: RuntimeInstructions = { constraints: [] },
): void {
  const keitraDir = join(worktreePath, ".keitra");
  const skillsDir = join(keitraDir, "skills");
  mkdirSync(skillsDir, { recursive: true });

  writeFileSync(
    join(keitraDir, "task.md"),
    renderTaskMarkdown(
      task,
      skills.map((s) => s.name),
    ),
  );
  writeFileSync(join(keitraDir, "runtime-instructions.md"), renderRuntimeInstructions(runtimeInstructions));

  if (existsSync(skillsDir)) {
    rmSync(skillsDir, { recursive: true, force: true });
  }
  mkdirSync(skillsDir, { recursive: true });
  for (const skill of skills) {
    writeFileSync(join(skillsDir, `${skill.name}.md`), skill.body + "\n");
  }
}

/** Removes a single skill's injected file (used by `skill:detach`). */
export function removeInjectedSkill(worktreePath: string, skillName: string): void {
  const path = join(worktreePath, ".keitra", "skills", `${skillName}.md`);
  if (existsSync(path)) rmSync(path);
}
