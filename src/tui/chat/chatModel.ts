import type { SecretaryMessage } from "../../core/db/repositories/secretaryMessageRepository.js";
import type { Task } from "../../core/domain/task.js";
import type { OutboundActionRecord } from "../../core/db/repositories/outboundActionRepository.js";

export type ChatInput =
  | { kind: "empty" }
  | { kind: "message"; text: string }
  | { kind: "command"; name: string; arg: string };

/** A line the user typed: a slash command, or something to say to the secretary. */
export function parseChatInput(raw: string): ChatInput {
  const text = raw.trim();
  if (!text) return { kind: "empty" };
  // "//foo" sends "/foo" as a message, for when you mean the slash.
  if (text.startsWith("//")) return { kind: "message", text: text.slice(1) };
  const m = /^\/([a-zA-Z?]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (m) return { kind: "command", name: m[1]!.toLowerCase(), arg: (m[2] ?? "").trim() };
  return { kind: "message", text };
}

/**
 * What can go into the scrollback for good and what is still changing:
 * everything before the first reply that is still streaming is settled.
 */
export function splitSettled(messages: SecretaryMessage[]): { settled: SecretaryMessage[]; live: SecretaryMessage[] } {
  const firstPending = messages.findIndex((m) => m.pending);
  if (firstPending < 0) return { settled: messages, live: [] };
  return { settled: messages.slice(0, firstPending), live: messages.slice(firstPending) };
}

const IN_FLIGHT = new Set(["ANALYZING", "PREPARING", "WORKING", "TESTING", "REVIEWING", "PUBLISHING"]);
const WAITING_LABEL: Record<string, string> = { input: "返事待ち", review: "確認待ち", approval: "承認待ち" };

export interface WaitingSummary {
  /** One line per thing that needs the user, most actionable first. */
  lines: string[];
  running: number;
  queued: number;
}

export function waitingSummary(tasks: Task[], proposals: OutboundActionRecord[]): WaitingSummary {
  const lines: string[] = [];
  const withProposal = new Set<string>();
  for (const action of proposals) {
    withProposal.add(action.taskId);
    const task = tasks.find((t) => t.id === action.taskId);
    lines.push(`#${action.id} ${task ? `「${task.title}」の` : ""}push/PR  /show ${action.id} · /approve ${action.id} · /deny ${action.id}`);
  }
  for (const task of tasks) {
    if (task.status !== "WAITING_USER" || withProposal.has(task.id)) continue;
    lines.push(`「${task.title}」が${WAITING_LABEL[task.waitingKind ?? ""] ?? "あなた待ち"}（${task.id}）`);
  }
  return {
    lines,
    running: tasks.filter((t) => IN_FLIGHT.has(t.status) && t.status !== "PREPARING").length,
    queued: tasks.filter((t) => t.status === "QUEUED" || t.status === "PREPARING").length,
  };
}

export const CHAT_HELP = [
  "話しかけるだけで秘書に伝わります。いくつ頼んでも、それぞれ別のコンテナで並行に進みます。",
  "/tasks            タスクの一覧",
  "/show <番号>      push/PRの提案の中身",
  "/approve <番号>   push/PRを承認して実行（承認はあなたがここで打ったときだけ）",
  "/deny <番号>      push/PRを見送る",
  "/tui              カード表示の画面を開く（keitra tui）",
  "/exit             終わる（Ctrl+C でも）。秘書とタスクは裏で動き続けます",
];

const STATUS_LABEL: Record<string, string> = {
  QUEUED: "受付",
  ANALYZING: "整理中",
  PREPARING: "準備中",
  WORKING: "作業中",
  TESTING: "テスト中",
  REVIEWING: "レビュー中",
  PUBLISHING: "送信中",
  WAITING_USER: "あなた待ち",
  DONE: "完了",
  FAILED: "失敗",
  CANCELLED: "取り消し",
};

export function taskLines(tasks: Task[]): string[] {
  const open = tasks.filter((t) => t.status !== "DONE" && t.status !== "CANCELLED");
  if (open.length === 0) return ["動いているタスクはありません。"];
  return open.map((t) => `${t.id}  ${STATUS_LABEL[t.status] ?? t.status}  ${t.title}`);
}

/** Parses "#12" or "12" into an id. */
export function parseId(arg: string): number | null {
  const m = /^#?(\d+)$/.exec(arg.trim());
  return m ? Number(m[1]) : null;
}
