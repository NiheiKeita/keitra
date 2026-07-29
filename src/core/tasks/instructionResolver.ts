/**
 * Priority order for conflicting instructions targeting the same aspect of a
 * task (e.g. two instructions both about "which test command to run").
 * Highest priority wins. This mirrors 要件定義 v2 章10's intent: a live user
 * instruction always overrides what was decided earlier, and the secretary's
 * own inferences are the lowest-priority fallback.
 */
export const INSTRUCTION_SOURCE_PRIORITY = [
  "user_direct",
  "task_description",
  "repository_default",
  "secretary",
] as const;

export type InstructionSource = (typeof INSTRUCTION_SOURCE_PRIORITY)[number];

export interface Instruction {
  /** What aspect of the task this instruction governs, e.g. "test-command", "scope". */
  target: string;
  source: InstructionSource;
  content: string;
  /** Free-form provenance, e.g. message id or skill name. */
  origin?: string;
}

export interface ResolvedInstruction {
  target: string;
  applied: Instruction;
  discarded: Instruction[];
  reason: string;
}

function sourceRank(source: InstructionSource): number {
  return INSTRUCTION_SOURCE_PRIORITY.indexOf(source);
}

/**
 * Groups instructions by `target` and picks the highest-priority one in each
 * group. Ties (same source, same target) are broken by array order — later
 * instructions of the same source win, since they are assumed to be more
 * recent.
 */
export function resolveInstructions(instructions: Instruction[]): ResolvedInstruction[] {
  const byTarget = new Map<string, Instruction[]>();
  for (const instruction of instructions) {
    const group = byTarget.get(instruction.target) ?? [];
    group.push(instruction);
    byTarget.set(instruction.target, group);
  }

  const resolved: ResolvedInstruction[] = [];
  for (const [target, group] of byTarget) {
    if (group.length === 1) {
      resolved.push({
        target,
        applied: group[0]!,
        discarded: [],
        reason: "only one instruction for this target",
      });
      continue;
    }

    let applied = group[0]!;
    for (const candidate of group.slice(1)) {
      if (sourceRank(candidate.source) <= sourceRank(applied.source)) {
        applied = candidate;
      }
    }
    const discarded = group.filter((i) => i !== applied);
    resolved.push({
      target,
      applied,
      discarded,
      reason: `source '${applied.source}' outranks ${discarded.map((d) => `'${d.source}'`).join(", ")}`,
    });
  }
  return resolved;
}
