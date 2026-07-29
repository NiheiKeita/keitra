import { readFileSync } from "node:fs";
import { z } from "zod";
import type { AgentAdapter } from "../agent/agentAdapter.js";
import { parseSkillFile } from "../skills/skillLoader.js";
import { buildPlanPrompt, JSON_RETRY_PROMPT } from "./prompts/planPrompt.js";
import { extractJson } from "./jsonExtractor.js";

export const SecretaryPlanSchema = z.object({
  title: z.string().min(1),
  description: z.string().default(""),
  priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
  skills: z.array(z.string()).default([]),
  reasoning: z.string().default(""),
});

export type SecretaryPlan = z.infer<typeof SecretaryPlanSchema>;

export class SecretaryPlanError extends Error {
  constructor(
    message: string,
    readonly rawResponses: string[],
  ) {
    super(message);
    this.name = "SecretaryPlanError";
  }
}

export interface SecretaryPlanResult {
  plan: SecretaryPlan;
  retried: boolean;
  rawResponse: string;
}

/**
 * The secretary AI: a read-only ACP session that turns a natural language
 * request into a structured task definition. Its output must be persisted
 * by the caller (see TASK_CREATED/SECRETARY_PLAN_CREATED events) — Keitra
 * never re-asks the secretary for the same decision.
 */
export class Secretary {
  private readonly secretarySkillBody: string;

  constructor(
    private readonly adapter: AgentAdapter,
    secretarySkillPath: string,
  ) {
    const skill = parseSkillFile(secretarySkillPath, readFileSync(secretarySkillPath, "utf-8"));
    this.secretarySkillBody = skill.body;
  }

  async plan(userRequest: string, opts: { cwd: string }): Promise<SecretaryPlanResult> {
    await this.adapter.initialize();
    const { sessionId } = await this.adapter.newSession({ cwd: opts.cwd });
    // NOTE: we deliberately do NOT switch to ACP "plan" mode here. Verified
    // against the real bridge (docs/acp-observed-schema.md #6): plan mode
    // makes Claude Code end its turn with a built-in "present plan for
    // approval" tool call instead of a plain-text reply, which (a) requires
    // a session/request_permission handler we'd otherwise not need and (b)
    // puts the plan in that tool's prose `plan` argument rather than as JSON
    // matching our schema. Read-only behavior is instead enforced only via
    // the skill's prompt instructions (soft enforcement) — an accepted MVP
    // trade-off for getting reliably parseable JSON back.
    this.adapter.onPermissionRequest(async (req) => {
      const first = req.options[0];
      return first ? { outcome: "selected", optionId: first.optionId } : { outcome: "cancelled" };
    });

    let buffer = "";
    this.adapter.onUpdate(sessionId, (update) => {
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = (update as { content?: { text?: string } }).content;
        buffer += content?.text ?? "";
      }
    });

    try {
      await this.adapter.prompt(sessionId, buildPlanPrompt(this.secretarySkillBody, userRequest));
      const firstResponse = buffer;
      const firstParsed = extractJson(firstResponse);
      if (firstParsed) {
        const result = SecretaryPlanSchema.safeParse(firstParsed);
        if (result.success) {
          return { plan: result.data, retried: false, rawResponse: firstResponse };
        }
      }

      buffer = "";
      await this.adapter.prompt(sessionId, JSON_RETRY_PROMPT);
      const secondResponse = buffer;
      const secondParsed = extractJson(secondResponse);
      if (secondParsed) {
        const result = SecretaryPlanSchema.safeParse(secondParsed);
        if (result.success) {
          return { plan: result.data, retried: true, rawResponse: secondResponse };
        }
      }

      throw new SecretaryPlanError("secretary did not return a valid plan after one retry", [
        firstResponse,
        secondResponse,
      ]);
    } finally {
      await this.adapter.stop();
    }
  }

  /** Asks the secretary to write a completion summary (plain prose, per the skill's "完了報告の形式"). */
  async summarize(context: string, opts: { cwd: string }): Promise<string> {
    await this.adapter.initialize();
    const { sessionId } = await this.adapter.newSession({ cwd: opts.cwd });
    this.adapter.onPermissionRequest(async (req) => {
      const first = req.options[0];
      return first ? { outcome: "selected", optionId: first.optionId } : { outcome: "cancelled" };
    });

    let buffer = "";
    this.adapter.onUpdate(sessionId, (update) => {
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = (update as { content?: { text?: string } }).content;
        buffer += content?.text ?? "";
      }
    });

    try {
      await this.adapter.prompt(
        sessionId,
        [this.secretarySkillBody, "", "---", "", "## 完了報告の依頼", "", context].join("\n"),
      );
      return buffer;
    } finally {
      await this.adapter.stop();
    }
  }
}
