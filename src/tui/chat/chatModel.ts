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
    lines.push(`「${task.title}」が${WAITING_LABEL[task.waitingKind ?? ""] ?? "あなた待ち"}`);
  }
  return {
    lines,
    running: tasks.filter((t) => IN_FLIGHT.has(t.status) && t.status !== "PREPARING").length,
    queued: tasks.filter((t) => t.status === "QUEUED" || t.status === "PREPARING").length,
  };
}

export interface SlashCommand {
  name: string;
  args?: string;
  description: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: "status", description: "全タスクの状況をすぐ表示（秘書を待たない）" },
  { name: "tasks", description: "終わっていないタスクの一覧" },
  { name: "show", args: "<番号>", description: "push/PRの提案の中身" },
  { name: "approve", args: "<番号>", description: "push/PRを承認して実行（承認はここで打ったときだけ）" },
  { name: "deny", args: "<番号>", description: "push/PRを見送る" },
  { name: "clear", description: "画面をすっきりさせる（会話は残ります）" },
  { name: "tui", description: "カード表示の画面を開く" },
  { name: "help", description: "使い方" },
  { name: "exit", description: "終わる。秘書とタスクは裏で動き続けます" },
];

/** Columns a string takes in a terminal: CJK and other wide characters count as two. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    width +=
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
        ? 2
        : 1;
  }
  return width;
}

export function padDisplay(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

/** Cuts `text` to fit `width` columns, ending with "…" when it had to cut. */
export function truncateDisplay(text: string, width: number): string {
  if (displayWidth(text) <= width) return text;
  let out = "";
  for (const ch of text) {
    if (displayWidth(out + ch) > width - 1) break;
    out += ch;
  }
  return `${out}…`;
}

/** Task ids are UUIDs; in notices they only add noise for the person reading. */
export function withoutTaskIds(text: string): string {
  return text.replace(/[（(][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[)）] ?/g, "");
}

function commandLabel(c: SlashCommand): string {
  return `/${c.name}${c.args ? ` ${c.args}` : ""}`;
}

export const CHAT_HELP = [
  "話しかけるだけで秘書に伝わります。いくつ頼んでも、それぞれ別のコンテナで並行に進みます。",
  "",
  ...SLASH_COMMANDS.map((c) => `${padDisplay(commandLabel(c), 16)} ${c.description}`),
  "",
  "Enter 送信 · 行末に \\ を付けて Enter で改行 · ↑↓ 履歴 · ←→ カーソル · Tab コマンド補完",
  "Ctrl+A/E 行頭/行末 · Ctrl+W 単語削除 · Ctrl+U 行を消す · Ctrl+C 入力を消す／終了",
];

/** Commands matching what's typed so far, while the user is still typing the command name. */
export function suggestCommands(input: string): SlashCommand[] {
  const m = /^\/([a-z]*)$/i.exec(input);
  if (!m) return [];
  const prefix = m[1]!.toLowerCase();
  return SLASH_COMMANDS.filter((c) => c.name.startsWith(prefix));
}

/** Tab: the completed command when exactly one matches (or all share a longer prefix), else null. */
export function completeCommand(input: string): string | null {
  const matches = suggestCommands(input);
  if (matches.length === 0) return null;
  if (matches.length === 1) return `/${matches[0]!.name}${matches[0]!.args ? " " : ""}`;
  let common = matches[0]!.name;
  for (const c of matches) while (!c.name.startsWith(common)) common = common.slice(0, -1);
  return common.length > input.length - 1 ? `/${common}` : null;
}

export function commandHintLine(c: SlashCommand): string {
  return `${padDisplay(commandLabel(c), 16)} ${c.description}`;
}

/** "たった今", "12分", "1時間5分". */
export function elapsedLabel(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "たった今";
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours}時間${minutes % 60}分` : `${hours}時間`;
}

export interface ActivityLine {
  taskId: string;
  title: string;
  label: string;
  /** How long it has been in this state. */
  elapsed: string;
}

/** Tasks being worked on right now, longest-running first. */
export function activityLines(tasks: Task[], now: number): ActivityLine[] {
  return tasks
    .filter((t) => IN_FLIGHT.has(t.status) && t.status !== "PREPARING")
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
    .map((t) => ({
      taskId: t.id,
      title: t.title,
      label: STATUS_LABEL[t.status] ?? t.status,
      elapsed: elapsedLabel(now - Date.parse(t.updatedAt)),
    }));
}

/** The /status answer: grouped, waiting-on-you first, without asking the secretary. */
export function statusLines(tasks: Task[], proposals: OutboundActionRecord[], now: number): string[] {
  const waiting = waitingSummary(tasks, proposals).lines;
  const running = activityLines(tasks, now);
  const queued = tasks.filter((t) => t.status === "QUEUED" || t.status === "PREPARING");
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const recent = tasks.filter((t) => (t.status === "DONE" || t.status === "FAILED") && Date.parse(t.updatedAt) >= dayAgo);
  const out: string[] = [];
  const section = (title: string, lines: string[]): void => {
    if (lines.length === 0) return;
    if (out.length) out.push("");
    out.push(title, ...lines.map((l) => `  ${l}`));
  };
  section(`あなた待ち（${waiting.length}）`, waiting);
  section(`作業中（${running.length}）`, running.map((r) => `${r.label}  ${r.title}  ${r.elapsed}`));
  section(`順番待ち（${queued.length}）`, queued.map((t) => t.title));
  section(
    `この24時間で終わったもの（${recent.length}）`,
    recent.map((t) => `${t.status === "DONE" ? "完了" : "失敗"}  ${t.title}`),
  );
  return out.length ? out : ["動いているタスクも、あなた待ちのものもありません。"];
}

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
