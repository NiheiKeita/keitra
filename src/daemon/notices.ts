import type { CalendarEvent } from "../core/calendar/calendarEvent.js";
import { clockTime } from "../core/calendar/timeZone.js";

/** Status changes worth telling the user about. */
export const NOTIFY_ON: ReadonlySet<string> = new Set(["DONE", "FAILED", "WAITING_USER"]);

const WAITING_LABEL: Record<string, string> = { input: "あなたの返事待ち", review: "確認待ち", approval: "承認待ち" };

/** What the conversation and the desktop say about one event. */
export interface Notice {
  /** For the conversation (the secretary passes it on). */
  note: string;
  /** For the desktop notification. */
  desktop: string;
}

/** A task reached DONE, FAILED or WAITING_USER. */
export function statusNotice(task: { id: string; title: string }, to: string, waitingKind?: unknown): Notice {
  const label =
    to === "WAITING_USER" ? (WAITING_LABEL[String(waitingKind)] ?? "あなた待ち") : to === "DONE" ? "完了" : "失敗";
  return {
    note: `「${task.title}」(${task.id}) が${label}になりました。`,
    desktop: `「${task.title}」が${label}になりました`,
  };
}

/** A calendar event is about to start. */
export function reminderNotice(event: CalendarEvent, nowMs: number, timeZone: string): Notice {
  const minutes = Math.max(1, Math.round((event.start.getTime() - nowMs) / 60_000));
  const at = clockTime(event.start, timeZone);
  const where = event.location ? `、場所: ${event.location}` : "";
  return {
    note: `予定のお知らせ: もうすぐ「${event.title}」です（${at}から、あと${minutes}分${where}）。`,
    desktop: `あと${minutes}分で「${event.title}」（${at}〜）`,
  };
}
