import { homedir } from "node:os";
import { join } from "node:path";
import type { CalendarConfig } from "../config/configLoader.js";
import type { CalendarEvent, CalendarSource } from "./calendarEvent.js";
import { CommandCalendarSource, IcsCalendarSource } from "./sources.js";
import { isValidTimeZone, localTimeZone } from "./timeZone.js";

/** iCloud and Outlook hand out webcal:// links; they are plain https underneath. */
export function icsUrl(url: string): string {
  return url.replace(/^webcal:\/\//i, "https://");
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

export interface UpcomingResult {
  events: CalendarEvent[];
  /** Sources that couldn't be read this time, with why. */
  errors: Array<{ source: string; message: string }>;
}

const FETCH_WINDOW_MS = 8 * 24 * 60 * 60 * 1000;

/**
 * Reads the configured calendars. Each source is fetched for the next week
 * at most once per `cacheMs`, so the daemon's minute-by-minute reminder
 * check doesn't hammer a calendar server.
 */
export class CalendarService {
  private readonly cache = new Map<string, { at: number; from: number; events: CalendarEvent[] }>();

  constructor(
    private readonly sources: CalendarSource[],
    readonly timeZone: string,
    private readonly opts: { cacheMs?: number; now?: () => number } = {},
  ) {}

  static fromConfig(config: CalendarConfig): CalendarService {
    const timeZone = config.time_zone && isValidTimeZone(config.time_zone) ? config.time_zone : localTimeZone();
    const sources = config.sources.map((s, i): CalendarSource => {
      const name = s.name ?? `${s.type}${i + 1}`;
      if (s.type === "command") return new CommandCalendarSource(name, s.command, s.args, s.timeout_seconds);
      if (s.type === "ics") return new IcsCalendarSource(name, s.url ? { url: icsUrl(s.url) } : { path: expandHome(s.path!) }, timeZone);
      return new IcsCalendarSource(name, { url: icsUrl(s.url) }, timeZone);
    });
    return new CalendarService(sources, timeZone, { cacheMs: config.refresh_minutes * 60_000 });
  }

  get configured(): boolean {
    return this.sources.length > 0;
  }

  async upcoming(from: Date, to: Date): Promise<UpcomingResult> {
    const now = this.opts.now?.() ?? Date.now();
    const cacheMs = this.opts.cacheMs ?? 5 * 60_000;
    const errors: UpcomingResult["errors"] = [];
    const all: CalendarEvent[] = [];
    await Promise.all(
      this.sources.map(async (source) => {
        const cached = this.cache.get(source.name);
        const fresh =
          cached && now - cached.at < cacheMs && cached.from <= from.getTime() && cached.from + FETCH_WINDOW_MS >= to.getTime();
        let events = fresh ? cached.events : null;
        if (!events) {
          const windowFrom = Math.min(from.getTime(), now - 60 * 60_000);
          try {
            events = await source.events(new Date(windowFrom), new Date(Math.max(to.getTime(), windowFrom + FETCH_WINDOW_MS)));
            this.cache.set(source.name, { at: now, from: windowFrom, events });
          } catch (err) {
            errors.push({ source: source.name, message: err instanceof Error ? err.message : String(err) });
            events = cached?.events ?? [];
          }
        }
        all.push(...events.filter((e) => e.end.getTime() > from.getTime() && e.start.getTime() < to.getTime()));
      }),
    );
    return { events: all.sort((a, b) => a.start.getTime() - b.start.getTime()), errors };
  }
}

/** Decides which events to remind about now; remembers what it already said. */
export class CalendarReminder {
  /** Events already mentioned, by key, with their start time so old ones can be forgotten. */
  private readonly told = new Map<string, number>();

  constructor(
    private readonly calendar: CalendarService,
    private readonly minutesBefore: number,
  ) {}

  get timeZone(): string {
    return this.calendar.timeZone;
  }

  async due(now: Date): Promise<CalendarEvent[]> {
    const windowMs = this.minutesBefore * 60_000;
    const { events } = await this.calendar.upcoming(now, new Date(now.getTime() + windowMs));
    const due = events.filter(
      (e) => !e.allDay && e.start.getTime() > now.getTime() && e.start.getTime() - now.getTime() <= windowMs && !this.told.has(e.key),
    );
    for (const e of due) this.told.set(e.key, e.start.getTime());
    for (const [key, start] of this.told) if (start < now.getTime()) this.told.delete(key);
    return due;
  }
}

/** Titles Outlook (and others) publish when only free/busy is shared. */
const AVAILABILITY_TITLES = new Set([
  "busy",
  "tentative",
  "free",
  "away",
  "out of office",
  "working elsewhere",
  "予定あり",
  "仮の予定",
  "空き時間",
  "外出中",
  "不在",
  "他の場所で作業中",
]);

/**
 * True when every event is just "Busy"/"予定あり" and the like: the calendar
 * was published as availability only, so the secretary can't say what's next.
 */
export function looksAvailabilityOnly(events: CalendarEvent[]): boolean {
  return events.length > 0 && events.every((e) => AVAILABILITY_TITLES.has(e.title.trim().toLowerCase()));
}
