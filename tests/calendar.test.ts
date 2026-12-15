import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { eventsFromIcs } from "../src/core/calendar/ics.js";
import { eventsFromCommandOutput } from "../src/core/calendar/sources.js";
import { CalendarReminder, CalendarService, icsUrl } from "../src/core/calendar/calendarService.js";
import type { CalendarEvent, CalendarSource } from "../src/core/calendar/calendarEvent.js";
import { clockTime, wallToInstant } from "../src/core/calendar/timeZone.js";
import { loadConfig } from "../src/core/config/configLoader.js";

const TZ = "Asia/Tokyo";

function ics(...events: string[]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", ...events, "END:VCALENDAR"].join("\r\n");
}

function vevent(lines: string[]): string {
  return ["BEGIN:VEVENT", ...lines, "END:VEVENT"].join("\r\n");
}

const range = (from: string, to: string) => ({ from: new Date(from), to: new Date(to), timeZone: TZ, source: "test" });

describe("ICS reader", () => {
  it("reads TZID, UTC, floating and all-day times", () => {
    const text = ics(
      vevent(["UID:a", "SUMMARY:定例", "DTSTART;TZID=Asia/Tokyo:20261216T100000", "DTEND;TZID=Asia/Tokyo:20261216T103000"]),
      vevent(["UID:b", "SUMMARY:Standup", "DTSTART:20261216T020000Z", "DURATION:PT15M"]),
      vevent(["UID:c", "SUMMARY:Lunch", "DTSTART:20261216T120000", "DTEND:20261216T130000"]),
      vevent(["UID:d", "SUMMARY:休み", "DTSTART;VALUE=DATE:20261217", "DTEND;VALUE=DATE:20261218"]),
      vevent(["UID:e", "SUMMARY:NY", "DTSTART;TZID=America/New_York:20261216T090000", "DTEND;TZID=America/New_York:20261216T100000"]),
    );
    const events = eventsFromIcs(text, range("2026-12-15T15:00:00Z", "2026-12-18T15:00:00Z"));
    const byTitle = Object.fromEntries(events.map((e) => [e.title, e]));
    expect(byTitle["定例"]!.start.toISOString()).toBe("2026-12-16T01:00:00.000Z");
    expect(byTitle["定例"]!.end.toISOString()).toBe("2026-12-16T01:30:00.000Z");
    expect(byTitle["Standup"]!.end.toISOString()).toBe("2026-12-16T02:15:00.000Z");
    expect(byTitle["Lunch"]!.start.toISOString()).toBe("2026-12-16T03:00:00.000Z");
    expect(byTitle["休み"]!.allDay).toBe(true);
    expect(byTitle["休み"]!.start.toISOString()).toBe("2026-12-16T15:00:00.000Z");
    expect(byTitle["NY"]!.start.toISOString()).toBe("2026-12-16T14:00:00.000Z");
    expect(events.map((e) => e.title)).toEqual(["定例", "Lunch", "Standup", "NY", "休み"].sort(
      (a, b) => byTitle[a]!.start.getTime() - byTitle[b]!.start.getTime(),
    ));
  });

  it("unfolds lines and unescapes text, and skips cancelled events", () => {
    const text = ics(
      vevent(["UID:a", "SUMMARY:長い\\, とても長い", " 会議", "LOCATION:会議室\\;A", "DTSTART:20261216T020000Z"]),
      vevent(["UID:b", "SUMMARY:なし", "STATUS:CANCELLED", "DTSTART:20261216T030000Z"]),
    );
    const events = eventsFromIcs(text, range("2026-12-15T00:00:00Z", "2026-12-17T00:00:00Z"));
    expect(events).toHaveLength(1);
    expect(events[0]!.title).toBe("長い, とても長い会議");
    expect(events[0]!.location).toBe("会議室;A");
  });

  it("expands weekly rules with BYDAY, COUNT and EXDATE, and moved occurrences", () => {
    const text = ics(
      vevent([
        "UID:w",
        "SUMMARY:1on1",
        "DTSTART;TZID=Asia/Tokyo:20261207T150000",
        "DTEND;TZID=Asia/Tokyo:20261207T153000",
        "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6",
        "EXDATE;TZID=Asia/Tokyo:20261209T150000",
      ]),
      vevent([
        "UID:w",
        "SUMMARY:1on1（移動）",
        "RECURRENCE-ID;TZID=Asia/Tokyo:20261214T150000",
        "DTSTART;TZID=Asia/Tokyo:20261214T170000",
        "DTEND;TZID=Asia/Tokyo:20261214T173000",
      ]),
    );
    const events = eventsFromIcs(text, range("2026-12-01T00:00:00Z", "2027-01-31T00:00:00Z"));
    const local = events.map((e) => `${e.title} ${e.start.toISOString()}`);
    expect(local).toEqual([
      "1on1 2026-12-07T06:00:00.000Z",
      "1on1（移動） 2026-12-14T08:00:00.000Z",
      "1on1 2026-12-16T06:00:00.000Z",
      "1on1 2026-12-21T06:00:00.000Z",
      "1on1 2026-12-23T06:00:00.000Z",
    ]);
  });

  it("expands daily rules with UNTIL and keeps the wall time across DST", () => {
    const text = ics(
      vevent([
        "UID:d",
        "SUMMARY:Daily",
        "DTSTART;TZID=America/New_York:20270312T090000",
        "DURATION:PT30M",
        "RRULE:FREQ=DAILY;UNTIL=20270316T000000Z",
      ]),
    );
    const events = eventsFromIcs(text, { ...range("2027-03-01T00:00:00Z", "2027-04-01T00:00:00Z"), timeZone: "America/New_York" });
    expect(events.map((e) => clockTime(e.start, "America/New_York"))).toEqual(["09:00", "09:00", "09:00", "09:00"]);
    expect(events.map((e) => e.start.toISOString().slice(11, 16))).toEqual(["14:00", "14:00", "13:00", "13:00"]);
  });

  it("expands monthly rules and skips days the month doesn't have", () => {
    const text = ics(vevent(["UID:m", "SUMMARY:月末", "DTSTART:20270131T000000Z", "RRULE:FREQ=MONTHLY;COUNT=3"]));
    const events = eventsFromIcs(text, range("2027-01-01T00:00:00Z", "2027-12-31T00:00:00Z"));
    expect(events.map((e) => e.start.toISOString().slice(0, 10))).toEqual(["2027-01-31", "2027-03-31", "2027-05-31"]);
  });

  it("converts wall times to instants", () => {
    expect(new Date(wallToInstant(Date.UTC(2026, 11, 16, 10, 0), TZ)).toISOString()).toBe("2026-12-16T01:00:00.000Z");
  });
});

describe("command source", () => {
  it("reads JSON events and drops ones out of range or unreadable", () => {
    const out = JSON.stringify([
      { title: "A", start: "2026-12-16T10:00:00+09:00", end: "2026-12-16T11:00:00+09:00" },
      { title: "B", start: "not a date" },
      { title: "C", start: "2027-06-01T10:00:00+09:00" },
    ]);
    const events = eventsFromCommandOutput(out, "mac", new Date("2026-12-15T00:00:00Z"), new Date("2026-12-20T00:00:00Z"));
    expect(events.map((e) => e.title)).toEqual(["A"]);
  });
});

class CountingSource implements CalendarSource {
  calls = 0;
  fail = false;
  constructor(readonly name: string, private readonly items: CalendarEvent[]) {}
  async events(): Promise<CalendarEvent[]> {
    this.calls++;
    if (this.fail) throw new Error("offline");
    return this.items;
  }
}

function event(title: string, start: string, minutes = 30): CalendarEvent {
  const s = new Date(start);
  return { key: `${title}@${s.getTime()}`, title, start: s, end: new Date(s.getTime() + minutes * 60_000), allDay: false, source: "x" };
}

describe("CalendarService and reminders", () => {
  it("caches per source and keeps the last good copy when a fetch fails", async () => {
    let now = Date.parse("2026-12-16T00:00:00Z");
    const source = new CountingSource("x", [event("A", "2026-12-16T01:00:00Z")]);
    const service = new CalendarService([source], TZ, { cacheMs: 60_000, now: () => now });
    const window = () => [new Date(now), new Date(now + 3 * 3_600_000)] as const;
    expect((await service.upcoming(...window())).events).toHaveLength(1);
    await service.upcoming(...window());
    expect(source.calls).toBe(1);
    now += 120_000;
    source.fail = true;
    const result = await service.upcoming(...window());
    expect(result.events).toHaveLength(1);
    expect(result.errors).toEqual([{ source: "x", message: "offline" }]);
  });

  it("reminds once per event, only inside the window", async () => {
    const source = new CountingSource("x", [event("会議", "2026-12-16T01:00:00Z"), event("後で", "2026-12-16T03:00:00Z")]);
    const reminder = new CalendarReminder(new CalendarService([source], TZ, { cacheMs: 0 }), 10);
    expect(await reminder.due(new Date("2026-12-16T00:45:00Z"))).toEqual([]);
    expect((await reminder.due(new Date("2026-12-16T00:52:00Z"))).map((e) => e.title)).toEqual(["会議"]);
    expect(await reminder.due(new Date("2026-12-16T00:55:00Z"))).toEqual([]);
  });

  it("takes Google, Outlook and iCloud addresses from config, and turns webcal into https", () => {
    const dir = mkdtempSync(join(tmpdir(), "keitra-cal-"));
    try {
      const path = join(dir, "config.yaml");
      writeFileSync(
        path,
        [
          "data_dir: /tmp/k",
          "worktree_root: /tmp/k/w",
          "calendar:",
          "  sources:",
          "    - type: google",
          "      url: https://calendar.google.com/calendar/ical/x/private-y/basic.ics",
          "    - type: outlook",
          "      url: https://outlook.office365.com/owa/calendar/x/y/calendar.ics",
          "    - type: icloud",
          "      url: webcal://p01-caldav.icloud.com/published/2/abc",
          "    - type: command",
          "      command: /usr/local/bin/my-cal",
        ].join("\n"),
      );
      const config = loadConfig(path, dir);
      expect(config.calendar.sources.map((s) => s.type)).toEqual(["google", "outlook", "icloud", "command"]);
      expect(config.calendar.remind_minutes_before).toBe(10);
      expect(CalendarService.fromConfig(config.calendar).configured).toBe(true);
      expect(icsUrl("webcal://p01-caldav.icloud.com/x")).toBe("https://p01-caldav.icloud.com/x");
      writeFileSync(path, "data_dir: /tmp/k\nworktree_root: /tmp/k/w\ncalendar:\n  sources:\n    - type: outlook\n      url: http://x\n");
      expect(() => loadConfig(path, dir)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
