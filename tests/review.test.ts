import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/core/config/configLoader.js";
import { blockingComments, buildReviewPrompt, MAX_DIFF_CHARS, parseReview } from "../src/core/review/reviewPrompt.js";
import { AcpReviewer, CommandReviewer, ReviewerError } from "../src/core/review/reviewers.js";
import { resolveReviewers, UnknownReviewerError } from "../src/core/review/reviewerRegistry.js";
import type {
  AgentAdapter,
  PermissionDecision,
  PermissionRequest,
  PromptResult,
} from "../src/core/agent/agentAdapter.js";
import type { SessionUpdate } from "../src/core/agent/acpSchemas.js";

const node = process.execPath;

describe("review prompt and parsing", () => {
  it("parses a JSON verdict, even inside prose and a code fence", () => {
    const review = parseReview(
      'Here you go:\n```json\n{"verdict":"changes_requested","summary":"x","comments":[{"file":"a.ts","line":2,"severity":"must","message":"bug"},{"severity":"loud","message":"odd severity"}]}\n```',
    );
    expect(review.verdict).toBe("changes_requested");
    expect(review.comments.map((c) => c.severity)).toEqual(["must", "should"]);
    expect(blockingComments(review, "must")).toHaveLength(1);
    expect(blockingComments(review, "should")).toHaveLength(2);
  });

  it("keeps a free-form answer as the summary instead of failing", () => {
    const review = parseReview("Looks fine to me.");
    expect(review).toEqual({ verdict: "unparsed", summary: "Looks fine to me.", comments: [] });
  });

  it("cuts very long diffs so the prompt fits a command-line argument", () => {
    const prompt = buildReviewPrompt({
      title: "t",
      description: "",
      diff: "x".repeat(MAX_DIFF_CHARS + 10),
      testCommand: "npm test",
      testPassed: true,
    });
    expect(prompt).toContain(`先頭 ${MAX_DIFF_CHARS} 文字のみ`);
    expect(prompt.length).toBeLessThan(MAX_DIFF_CHARS + 3000);
  });
});

describe("CommandReviewer", () => {
  it("passes the prompt as an argument when args has {prompt}", async () => {
    const reviewer = new CommandReviewer("echo", {
      command: node,
      args: ["-e", "process.stdout.write('got:' + process.argv[1])", "{prompt}"],
      timeout_seconds: 30,
    });
    expect(await reviewer.review("hello review")).toBe("got:hello review");
  });

  it("writes the prompt to stdin otherwise, and runs in an empty scratch directory", async () => {
    const reviewer = new CommandReviewer("stdin", {
      command: node,
      args: [
        "-e",
        "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(s+'|'+require('fs').readdirSync('.').length))",
      ],
      timeout_seconds: 30,
    });
    expect(await reviewer.review("via stdin")).toBe("via stdin|0");
  });

  it("reports a missing command, a non-zero exit and a timeout as ReviewerError", async () => {
    await expect(
      new CommandReviewer("missing", { command: "keitra-no-such-cli", args: [], timeout_seconds: 5 }).review("x"),
    ).rejects.toBeInstanceOf(ReviewerError);
    await expect(
      new CommandReviewer("fails", { command: node, args: ["-e", "process.exit(3)"], timeout_seconds: 5 }).review(
        "x",
      ),
    ).rejects.toThrow(/exited with 3/);
    await expect(
      new CommandReviewer("slow", {
        command: node,
        args: ["-e", "setTimeout(()=>{}, 10000)"],
        timeout_seconds: 1,
      }).review("x"),
    ).rejects.toThrow(/timed out/);
  });
});

class FakeAgent implements AgentAdapter {
  private updates: ((u: SessionUpdate) => void) | null = null;
  private permissions: ((req: PermissionRequest) => Promise<PermissionDecision>) | null = null;
  decisions: PermissionDecision[] = [];
  cwd = "";

  async initialize() {
    return { protocolVersion: 1, agentName: "fake" };
  }
  async newSession(opts: { cwd: string }) {
    this.cwd = opts.cwd;
    return { sessionId: "s" };
  }
  async prompt(): Promise<PromptResult> {
    this.decisions.push(
      await this.permissions!({
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow" },
          { optionId: "reject", kind: "reject_once", name: "Reject" },
        ],
        toolCall: { toolCallId: "t", title: "Edit file" },
      } as PermissionRequest),
    );
    this.updates?.({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: '{"verdict":"approve"}' } });
    return { stopReason: "end_turn" };
  }
  onUpdate(_s: string, handler: (u: SessionUpdate) => void) {
    this.updates = handler;
  }
  onPermissionRequest(handler: (req: PermissionRequest) => Promise<PermissionDecision>) {
    this.permissions = handler;
  }
  async setMode() {}
  async cancel() {}
  async stop() {}
}

describe("AcpReviewer", () => {
  it("refuses every tool request and returns the answer text", async () => {
    const agent = new FakeAgent();
    const answer = await new AcpReviewer("claude-code", () => agent).review("review this");
    expect(answer).toBe('{"verdict":"approve"}');
    expect(agent.decisions).toEqual([{ outcome: "selected", optionId: "reject" }]);
    expect(agent.cwd).toMatch(/keitra-review-/);
  });
});

describe("resolveReviewers", () => {
  const acp = { "claude-code": () => new FakeAgent(), codex: () => new FakeAgent() };

  it("knows the built-ins and the user's own reviewers, and rejects anything else", () => {
    const config = {
      ...defaultConfig("/tmp/keitra"),
      reviewers: { mine: { command: "my-review", args: ["{prompt}"], timeout_seconds: 60 } },
    };
    const reviewers = resolveReviewers(["claude-code", "codex", "copilot", "gemini", "mine", "copilot"], config, acp);
    expect(reviewers.map((r) => r.name)).toEqual(["claude-code", "codex", "copilot", "gemini", "mine"]);
    expect(reviewers[2]).toBeInstanceOf(CommandReviewer);
    expect(() => resolveReviewers(["nobody"], config, acp)).toThrow(UnknownReviewerError);
  });

  it("lets the user's config override a built-in command", () => {
    const config = {
      ...defaultConfig("/tmp/keitra"),
      reviewers: { copilot: { command: "gh", args: ["copilot", "{prompt}"], timeout_seconds: 60 } },
    };
    const [reviewer] = resolveReviewers(["copilot"], config, acp);
    expect(reviewer).toBeInstanceOf(CommandReviewer);
  });
});
