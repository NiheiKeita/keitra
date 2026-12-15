import { describe, expect, it } from "vitest";
import { reminderNotice, statusNotice } from "../src/daemon/notices.js";
import { byQueueOrder } from "../src/core/tasks/queueOrder.js";

describe("daemon notices", () => {
  const task = { id: "t1", title: "READMEを直す" };

  it("words status changes for the conversation and the desktop", () => {
    expect(statusNotice(task, "DONE")).toEqual({
      note: "「READMEを直す」(t1) が完了になりました。",
      desktop: "「READMEを直す」が完了になりました",
    });
    expect(statusNotice(task, "FAILED").desktop).toBe("「READMEを直す」が失敗になりました");
    expect(statusNotice(task, "WAITING_USER", "approval").desktop).toBe("「READMEを直す」が承認待ちになりました");
    expect(statusNotice(task, "WAITING_USER", "input").desktop).toBe("「READMEを直す」があなたの返事待ちになりました");
    expect(statusNotice(task, "WAITING_USER", undefined).desktop).toBe("「READMEを直す」があなた待ちになりました");
  });

  it("words calendar reminders with the time, minutes left and place", () => {
    const start = new Date("2026-12-16T01:00:00Z");
    const event = { key: "k", title: "週次定例", start, end: start, allDay: false, source: "outlook", location: "会議室A" };
    expect(reminderNotice(event, start.getTime() - 10 * 60_000, "Asia/Tokyo")).toEqual({
      note: "予定のお知らせ: もうすぐ「週次定例」です（10:00から、あと10分、場所: 会議室A）。",
      desktop: "あと10分で「週次定例」（10:00〜）",
    });
    expect(reminderNotice({ ...event, location: undefined }, start.getTime(), "Asia/Tokyo").note).toBe(
      "予定のお知らせ: もうすぐ「週次定例」です（10:00から、あと1分）。",
    );
  });
});

describe("queue order", () => {
  it("puts higher priority first, then older", () => {
    const tasks = [
      { id: "a", priority: "normal", createdAt: "2026-12-15T01:00:00Z" },
      { id: "b", priority: "urgent", createdAt: "2026-12-15T03:00:00Z" },
      { id: "c", priority: "normal", createdAt: "2026-12-15T00:00:00Z" },
      { id: "d", priority: "low", createdAt: "2026-12-14T00:00:00Z" },
      { id: "e", priority: "high", createdAt: "2026-12-15T02:00:00Z" },
    ] as const;
    expect([...tasks].sort(byQueueOrder).map((t) => t.id)).toEqual(["b", "e", "c", "a", "d"]);
  });
});
