import type { AgentAdapter } from "../agent/agentAdapter.js";
import type { CommandReviewerConfig, KeitraConfig } from "../config/configLoader.js";
import { AcpReviewer, CommandReviewer, type Reviewer } from "./reviewers.js";

/**
 * Built-in one-shot CLI reviewers. Non-interactive mode with no tools
 * allowed, so they can only answer. Any of these can be overridden, and
 * more added, under `reviewers:` in ~/.keitra/config.yaml.
 */
export const BUILTIN_COMMAND_REVIEWERS: Record<string, CommandReviewerConfig> = {
  copilot: { command: "copilot", args: ["-p", "{prompt}"], timeout_seconds: 600 },
  gemini: { command: "gemini", args: ["-p", "{prompt}"], timeout_seconds: 600 },
};

export interface AcpReviewerFactories {
  "claude-code": () => AgentAdapter;
  codex: () => AgentAdapter;
}

export class UnknownReviewerError extends Error {
  constructor(name: string, known: string[]) {
    super(`unknown reviewer "${name}". Known reviewers: ${known.join(", ")}`);
    this.name = "UnknownReviewerError";
  }
}

export function knownReviewerNames(config: KeitraConfig): string[] {
  return [...new Set(["claude-code", "codex", ...Object.keys(BUILTIN_COMMAND_REVIEWERS), ...Object.keys(config.reviewers)])];
}

/** Turns reviewer names (from the repository config or `--reviewer`) into reviewers. */
export function resolveReviewers(names: string[], config: KeitraConfig, acp: AcpReviewerFactories): Reviewer[] {
  return [...new Set(names)].map((name) => {
    const custom = config.reviewers[name];
    if (custom) return new CommandReviewer(name, custom);
    if (name === "claude-code" || name === "codex") return new AcpReviewer(name, acp[name]);
    const builtin = BUILTIN_COMMAND_REVIEWERS[name];
    if (builtin) return new CommandReviewer(name, builtin);
    throw new UnknownReviewerError(name, knownReviewerNames(config));
  });
}
