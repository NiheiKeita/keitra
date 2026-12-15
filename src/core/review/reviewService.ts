import type { Task } from "../domain/task.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import type { MessageService } from "../tasks/messageService.js";
import { maskSecrets } from "../security/secretMasking.js";
import type { Reviewer } from "./reviewers.js";
import { blockingComments, buildReviewPrompt, formatComment, parseReview, type ParsedReview } from "./reviewPrompt.js";

export interface ReviewOutcome {
  reviewer: string;
  /** null when the reviewer could not be run (not installed, timed out, crashed). */
  review: ParsedReview | null;
  error?: string;
}

export interface ReviewRound {
  outcomes: ReviewOutcome[];
  /** Findings to send back to the worker, already formatted, one per line. */
  blocking: string[];
}

/**
 * Runs the chosen reviewers side by side on a verified diff. A reviewer
 * that fails to run is reported, not fatal: the work was already verified.
 */
export class ReviewService {
  constructor(
    private readonly events: EventRepository,
    private readonly messages: MessageService,
  ) {}

  async review(
    task: Task,
    reviewers: Reviewer[],
    input: { diff: string; testCommand: string | null; testPassed: boolean | null; blockOn: "must" | "should"; round: number },
  ): Promise<ReviewRound> {
    const prompt = buildReviewPrompt({
      title: task.title,
      description: task.description,
      diff: maskSecrets(input.diff),
      testCommand: input.testCommand,
      testPassed: input.testPassed,
    });
    this.events.append({
      event: "REVIEW_REQUESTED",
      taskId: task.id,
      actor: "secretary",
      data: { reviewers: reviewers.map((r) => r.name), round: input.round },
    });

    const outcomes = await Promise.all(
      reviewers.map(async (reviewer): Promise<ReviewOutcome> => {
        try {
          return { reviewer: reviewer.name, review: parseReview(await reviewer.review(prompt)) };
        } catch (err) {
          return { reviewer: reviewer.name, review: null, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );

    const blocking: string[] = [];
    for (const outcome of outcomes) {
      const found = outcome.review ? blockingComments(outcome.review, input.blockOn) : [];
      blocking.push(...found.map((c) => `${outcome.reviewer}: ${formatComment(c)}`));
      this.events.append({
        event: "REVIEW_RESULT",
        taskId: task.id,
        actor: outcome.reviewer,
        data: {
          round: input.round,
          verdict: outcome.review?.verdict ?? "error",
          comments: outcome.review?.comments.length ?? 0,
          blocking: found.length,
          error: outcome.error,
        },
      });
      this.messages.send(
        { taskId: task.id, role: "reviewer", content: renderOutcome(outcome) },
        outcome.reviewer,
      );
    }
    return { outcomes, blocking };
  }
}

function renderOutcome(outcome: ReviewOutcome): string {
  if (!outcome.review) return `${outcome.reviewer} のレビューは実行できませんでした: ${outcome.error}`;
  const { verdict, summary, comments } = outcome.review;
  const head =
    verdict === "approve" ? "承認" : verdict === "changes_requested" ? "修正を依頼" : "形式外の回答";
  return [
    `${outcome.reviewer} のレビュー: ${head}${summary ? ` — ${summary}` : ""}`,
    ...comments.map((c) => `- ${formatComment(c)}`),
  ].join("\n");
}

/** What the worker is told when reviewers asked for changes. */
export function reviewFeedbackPrompt(blocking: string[]): string {
  return [
    "レビュアーから、直すべき指摘がありました。",
    ...blocking.map((line) => `- ${line}`),
    "妥当な指摘は直してコミットしてください。誤りだと考える指摘は直さず、理由を短く書いてください。",
  ].join("\n");
}
