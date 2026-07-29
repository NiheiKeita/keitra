import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import type { Skill, SkillMeta } from "../domain/skill.js";

function listMarkdownFiles(dir: string): string[] {
  const entries = readdirSync(dir);
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      files.push(...listMarkdownFiles(fullPath));
    } else if (entry.endsWith(".md")) {
      files.push(fullPath);
    }
  }
  return files;
}

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

export function parseSkillFile(filePath: string, raw: string): Skill {
  const match = FRONTMATTER_PATTERN.exec(raw);
  if (!match) {
    throw new Error(`Skill file ${filePath} is missing YAML frontmatter (--- ... ---)`);
  }
  const [, frontmatter, body] = match;
  const meta = parse(frontmatter ?? "") as SkillMeta;
  if (!meta?.name) {
    throw new Error(`Skill file ${filePath} frontmatter is missing required field 'name'`);
  }
  return { name: meta.name, filePath, meta, body: (body ?? "").trim() };
}

/** Recursively loads every `*.md` skill under `skillsDir`. */
export function loadSkills(skillsDir: string): Skill[] {
  const files = listMarkdownFiles(skillsDir);
  return files.map((filePath) => parseSkillFile(filePath, readFileSync(filePath, "utf-8")));
}
