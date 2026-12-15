import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eventsFromIcs } from "../src/core/calendar/ics.js";
import { ianaFromWindowsZone } from "../src/core/calendar/windowsZones.js";
import { looksAvailabilityOnly } from "../src/core/calendar/calendarService.js";
import type { CalendarEvent } from "../src/core/calendar/calendarEvent.js";
import { addCalendarSource, maskCalendarUrl } from "../src/core/config/calendarSetup.js";
import { loadConfig } from "../src/core/config/configLoader.js";

const OUTLOOK_URL = "https://outlook.office365.com/owa/calendar/abc123@example.com/secret456/calendar.ics";

function outlookIcs(...events: string[]): string {
  return [
    "BEGIN:VCALENDAR",
    "PRODID:Microsoft Exchange Server 2010",
    "VERSION:2.0",
    "BEGIN:VTIMEZONE",
    "TZID:Tokyo Standard Time",
    "BEGIN:STANDARD",
    "DTSTART:16010101T000000",
    "TZOFFSETFROM:+0900",
    "TZOFFSETTO:+0900",
    "END:STANDARD",
    "END:VTIMEZONE",
    ...events,
    "END:VCALENDAR",
  ].join("\r\n");
}

const vevent = (lines: string[]) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"].join("\r\n");
const range = (from: string, to: string, timeZone = "UTC") => ({
  from: new Date(from),
  to: new Date(to),
  timeZone,
  source: "outlook",
});

describe("Outlook time zones", () => {
  it("maps Windows and display names to IANA zones", () => {
    expect(ianaFromWindowsZone("Tokyo Standard Time")).toBe("Asia/Tokyo");
    expect(ianaFromWindowsZone('"Pacific Standard Time"')).toBe("America/Los_Angeles");
    expect(ianaFromWindowsZone("(UTC+09:00) Osaka, Sapporo, Tokyo")).toBe("Asia/Tokyo");
    expect(ianaFromWindowsZone("(UTC+04:00) Somewhere")).toBe("Etc/GMT-4");
    expect(ianaFromWindowsZone("(UTC) Coordinated Universal Time")).toBe("UTC");
    expect(ianaFromWindowsZone("(UTC+05:45) Somewhere")).toBeNull();
    expect(ianaFromWindowsZone("Not A Zone")).toBeNull();
  });

  it("reads Outlook events at the right instant even when the fallback zone differs", () => {
    const text = outlookIcs(
      vevent([
        "UID:o1",
        "SUMMARY:週次定例",
        "DTSTART;TZID=Tokyo Standard Time:20261216T100000",
        "DTEND;TZID=Tokyo Standard Time:20261216T110000",
      ]),
      vevent([
        "UID:o2",
        "SUMMARY:US sync",
        'DTSTART;TZID="Pacific Standard Time":20261216T090000',
        'DTEND;TZID="Pacific Standard Time":20261216T093000',
      ]),
    );
    const events = eventsFromIcs(text, range("2026-12-15T00:00:00Z", "2026-12-18T00:00:00Z"));
    expect(events.map((e) => [e.title, e.start.toISOString()])).toEqual([
      ["週次定例", "2026-12-16T01:00:00.000Z"],
      ["US sync", "2026-12-16T17:00:00.000Z"],
    ]);
  });

  it("expands a weekly Outlook series in its Windows zone", () => {
    const text = outlookIcs(
      vevent([
        "UID:o3",
        "SUMMARY:朝会",
        "RRULE:FREQ=WEEKLY;BYDAY=MO,WE",
        "DTSTART;TZID=Tokyo Standard Time:20261214T093000",
        "DTEND;TZID=Tokyo Standard Time:20261214T094500",
      ]),
    );
    const events = eventsFromIcs(text, range("2026-12-14T00:00:00Z", "2026-12-21T00:00:00Z"));
    expect(events.map((e) => e.start.toISOString())).toEqual(["2026-12-14T00:30:00.000Z", "2026-12-16T00:30:00.000Z"]);
  });
});

describe("availability-only calendars", () => {
  const ev = (title: string): CalendarEvent => ({
    key: title,
    title,
    start: new Date(0),
    end: new Date(0),
    allDay: false,
    source: "outlook",
  });

  it("spots calendars published as free/busy only", () => {
    expect(looksAvailabilityOnly([ev("Busy"), ev("予定あり"), ev("Tentative")])).toBe(true);
    expect(looksAvailabilityOnly([ev("Busy"), ev("週次定例")])).toBe(false);
    expect(looksAvailabilityOnly([])).toBe(false);
  });
});

describe("calendar:add config writing", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "keitra-cal-"));
    dirs.push(d);
    return d;
  };

  it("adds an Outlook calendar, keeping comments and other settings", () => {
    const dir = tmp();
    const path = join(dir, "config.yaml");
    writeFileSync(
      path,
      `# my keitra settings\ndata_dir: ${dir}\nworktree_root: ${dir}/wt\nmax_running_agents: 5 # more please\ncalendar:\n  remind_minutes_before: 15\n`,
    );
    expect(addCalendarSource(path, dir, { type: "outlook", url: OUTLOOK_URL })).toEqual({ added: true, count: 1 });
    const text = readFileSync(path, "utf-8");
    expect(text).toContain("# my keitra settings");
    expect(text).toContain("max_running_agents: 5 # more please");
    const config = loadConfig(path, dir);
    expect(config.max_running_agents).toBe(5);
    expect(config.calendar.remind_minutes_before).toBe(15);
    expect(config.calendar.sources).toEqual([{ type: "outlook", url: OUTLOOK_URL }]);
  });

  it("adds next to existing sources, skips duplicates, and creates the file if needed", () => {
    const dir = tmp();
    const path = join(dir, "nested", "config.yaml");
    expect(addCalendarSource(path, dir, { type: "outlook", url: OUTLOOK_URL, name: "work" })).toEqual({ added: true, count: 1 });
    expect(addCalendarSource(path, dir, { type: "outlook", url: OUTLOOK_URL })).toEqual({ added: false, count: 1 });
    expect(addCalendarSource(path, dir, { type: "google", url: "https://calendar.google.com/calendar/ical/x/basic.ics" })).toEqual({
      added: true,
      count: 2,
    });
    const config = loadConfig(path, dir);
    expect(config.calendar.sources.map((s) => s.type)).toEqual(["outlook", "google"]);
    expect(config.data_dir).toBe(dir);
  });

  it("refuses the HTML link and non-https addresses without touching the file", () => {
    const dir = tmp();
    const path = join(dir, "config.yaml");
    writeFileSync(path, `data_dir: ${dir}\nworktree_root: ${dir}/wt\n`);
    expect(() =>
      addCalendarSource(path, dir, { type: "outlook", url: "https://outlook.office365.com/owa/calendar/a/b/calendar.html" }),
    ).toThrow(/ICS link/);
    expect(() => addCalendarSource(path, dir, { type: "outlook", url: "http://example.com/a.ics" })).toThrow(/https/);
    expect(readFileSync(path, "utf-8")).toBe(`data_dir: ${dir}\nworktree_root: ${dir}/wt\n`);
  });

  it("shows only the host of a secret address", () => {
    expect(maskCalendarUrl(OUTLOOK_URL)).toBe("outlook.office365.com/…");
    expect(maskCalendarUrl("webcal://p01-caldav.icloud.com/published/2/xyz")).toBe("p01-caldav.icloud.com/…");
  });
});
