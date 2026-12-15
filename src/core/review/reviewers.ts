import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter } from "../agent/agentAdapter.js";
import type { CommandReviewerConfig } from "../config/configLoader.js";

/** Takes the review prompt, returns the reviewer's raw answer. */
export interface Reviewer {
  readonly name: string;
  review(prompt: string): Promise<string>;
}

export class ReviewerError extends Error {
  constructor(
    readonly reviewer: string,
    message: string,
  ) {
    super(`${reviewer}: ${message}`);
    this.name = "ReviewerError";
  }
}

/**
 * Reviewers run on the host but in an empty scratch directory: the diff is
 * in the prompt, and nothing of the repository is there to read or change.
 */
function withScratchDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "keitra-review-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** An ACP agent (Claude Code, Codex) as a reviewer. Every tool request is refused. */
export class AcpReviewer implements Reviewer {
  constructor(
    readonly name: string,
    private readonly adapterFactory: () => AgentAdapter,
  ) {}

  review(prompt: string): Promise<string> {
    return withScratchDir(async (cwd) => {
      const adapter = this.adapterFactory();
      adapter.onPermissionRequest(async (req) => {
        const reject = req.options.find((o) => o.kind === "reject_once" || o.kind === "reject_always");
        return reject ? { outcome: "selected", optionId: reject.optionId } : { outcome: "cancelled" };
      });
      try {
        await adapter.initialize();
        const { sessionId } = await adapter.newSession({ cwd });
        let buffer = "";
        adapter.onUpdate(sessionId, (update) => {
          if (update.sessionUpdate === "agent_message_chunk") {
            buffer += (update as { content?: { text?: string } }).content?.text ?? "";
          }
        });
        await adapter.prompt(sessionId, prompt);
        return buffer;
      } finally {
        await adapter.stop();
      }
    });
  }
}

export type SpawnFn = typeof spawn;

/**
 * A one-shot CLI as a reviewer, e.g. `copilot -p {prompt}` or `gemini -p {prompt}`.
 * Arguments are passed as an array (no shell). Without "{prompt}" in args,
 * the prompt is written to stdin.
 */
export class CommandReviewer implements Reviewer {
  constructor(
    readonly name: string,
    private readonly config: CommandReviewerConfig,
    private readonly spawnFn: SpawnFn = spawn,
  ) {}

  review(prompt: string): Promise<string> {
    const usesArg = this.config.args.some((a) => a.includes("{prompt}"));
    const args = this.config.args.map((a) => a.split("{prompt}").join(prompt));
    return withScratchDir(
      (cwd) =>
        new Promise<string>((resolve, reject) => {
          const child = this.spawnFn(this.config.command, args, {
            cwd,
            stdio: [usesArg ? "ignore" : "pipe", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          const timer = setTimeout(() => {
            child.kill("SIGTERM");
            reject(new ReviewerError(this.name, `timed out after ${this.config.timeout_seconds}s`));
          }, this.config.timeout_seconds * 1000);
          child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
          child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
          child.on("error", (err) => {
            clearTimeout(timer);
            reject(new ReviewerError(this.name, `could not start ${this.config.command}: ${err.message}`));
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(stdout);
            else reject(new ReviewerError(this.name, `exited with ${code}: ${stderr.trim().slice(-500)}`));
          });
          if (!usesArg) {
            child.stdin?.end(prompt);
          }
        }),
    );
  }
}
