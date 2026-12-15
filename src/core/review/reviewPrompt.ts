import { z } from "zod";
import { extractJson } from "../secretary/jsonExtractor.js";

export const REVIEW_SEVERITIES = ["must", "should", "nit"] as const;
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

const CommentSchema = z.object({
  file: z.string().nullable().optional(),
  line: z.number().int().nullable().optional(),
  severity: z.enum(REVIEW_SEVERITIES).catch("should"),
  message: z.string().min(1),
});

const ReviewSchema = z.object({
  verdict: z.enum(["approve", "changes_requested"]),
  summary: z.string().default(""),
  comments: z.array(CommentSchema).default([]),
});

export type ReviewComment = z.infer<typeof CommentSchema>;

export interface ParsedReview {
  /** "unparsed" when the reviewer didn't answer in the asked-for JSON. */
  verdict: "approve" | "changes_requested" | "unparsed";
  summary: string;
  comments: ReviewComment[];
}

/** Long diffs are cut so the prompt fits a command-line argument. */
export const MAX_DIFF_CHARS = 60_000;

export function buildReviewPrompt(input: {
  title: string;
  description: string;
  diff: string;
  testCommand: string | null;
  testPassed: boolean | null;
}): string {
  const truncated = input.diff.length > MAX_DIFF_CHARS;
  const diff = truncated ? input.diff.slice(0, MAX_DIFF_CHARS) : input.diff;
  return [
    "あなたはコードレビュアーです。以下の変更をレビューしてください。ファイルの編集やコマンドの実行はせず、回答だけを返してください。",
    "",
    `## タスク: ${input.title}`,
    input.description || "(説明なし)",
    "",
    "## 外側での検証",
    input.testCommand
      ? `テストコマンド \`${input.testCommand}\` は${input.testPassed ? "成功" : "失敗"}しています。`
      : "テストコマンドは設定されていません。",
    "",
    "## 見てほしい点",
    "- タスクの目的を満たしているか",
    "- バグ、境界値、エラー処理の漏れ",
    "- セキュリティ上の問題（秘密情報、インジェクション、権限）",
    "- テストが足りているか、テストを弱めていないか",
    "",
    "## 回答の形式",
    "次の形のJSONだけを返してください。",
    "```json",
    '{"verdict": "approve" | "changes_requested", "summary": "一言のまとめ", "comments": [{"file": "path", "line": 12, "severity": "must" | "should" | "nit", "message": "指摘"}]}',
    "```",
    "must はマージ前に必ず直すべきもの、should は直したほうがよいもの、nit は好みの範囲です。",
    "",
    `## 差分${truncated ? `（長いため先頭 ${MAX_DIFF_CHARS} 文字のみ）` : ""}`,
    "```diff",
    diff,
    "```",
  ].join("\n");
}

export function parseReview(text: string): ParsedReview {
  const parsed = ReviewSchema.safeParse(extractJson(text));
  if (parsed.success) return parsed.data;
  const trimmed = text.trim();
  return {
    verdict: "unparsed",
    summary: trimmed.slice(0, 2000),
    comments: [],
  };
}

/** Findings that should go back to the worker, given the repository's block_on setting. */
export function blockingComments(review: ParsedReview, blockOn: "must" | "should"): ReviewComment[] {
  return review.comments.filter((c) => c.severity === "must" || (blockOn === "should" && c.severity === "should"));
}

export function formatComment(comment: ReviewComment): string {
  const where = comment.file ? `${comment.file}${comment.line ? `:${comment.line}` : ""}: ` : "";
  return `[${comment.severity}] ${where}${comment.message}`;
}
