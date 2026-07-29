import type { SessionRepository } from "../db/repositories/sessionRepository.js";
import type { KeitraConfig } from "../config/configLoader.js";

export interface ConcurrencyDecision {
  allowed: boolean;
  reason?: string;
}

/**
 * Decides whether a new agent session may start right now, based on counts
 * read straight from the `agent_sessions` table. Because that table is the
 * one piece of shared state every `keitra` process actually agrees on (no
 * daemon exists — see Phase 8's README note), this works correctly even
 * across concurrent CLI invocations, without any in-memory coordination.
 */
export class ConcurrencyGate {
  constructor(
    private readonly sessions: SessionRepository,
    private readonly config: KeitraConfig,
  ) {}

  check(repositoryId: string): ConcurrencyDecision {
    const runningTotal = this.sessions.countActive();
    if (runningTotal >= this.config.max_running_agents) {
      return {
        allowed: false,
        reason: `max_running_agents (${this.config.max_running_agents}) reached (${runningTotal} running)`,
      };
    }

    // MVP note: Keitra always uses a single fixed model (Phase 6's "no model
    // auto-selection" scope cut), so there is no "cheap" vs "strong" model
    // distinction yet — every running agent counts against this limit too.
    if (runningTotal >= this.config.max_strong_models) {
      return {
        allowed: false,
        reason: `max_strong_models (${this.config.max_strong_models}) reached (${runningTotal} running)`,
      };
    }

    const perRepo = this.sessions.countActiveForRepository(repositoryId);
    if (perRepo >= this.config.max_tasks_per_repository) {
      return {
        allowed: false,
        reason: `max_tasks_per_repository (${this.config.max_tasks_per_repository}) reached for this repository (${perRepo} running)`,
      };
    }

    return { allowed: true };
  }
}
