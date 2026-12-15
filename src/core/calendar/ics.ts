import type { CalendarEvent } from "./calendarEvent.js";
import { isValidTimeZone, wallToInstant } from "./timeZone.js";
import { ianaFromWindowsZone } from "./windowsZones.js";

/**
 * A small iCalendar (RFC 5545) reader for what calendars actually export:
 * VEVENTs with SUMMARY/LOCATION/DTSTART/DTEND/DURATION, time zones by TZID
 * (resolved with Intl), all-day events, and the common RRULEs (DAILY,
 * WEEKLY with BYDAY, MONTHLY by day of month, YEARLY; INTERVAL, COUNT,
 * UNTIL), EXDATE and moved occurrences (RECURRENCE-ID). Anything it can't
 * read is skipped rather than guessed.
 */

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

interface WallTime {
  /** The wall clock written as if it were UTC. */
  wall: number;
  /** "UTC" for ...Z, the TZID, or the fallback zone for floating times. */
  zone: string;
  allDay: boolean;
}

interface RawEvent {
  uid: string;
  title: string;
  location?: string;
  start: WallTime;
  durationMs: number;
  rrule?: Record<string, string>;
  exdates: Set<number>;
  recurrenceId?: number;
  cancelled: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_OCCURRENCES = 5000;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function unfold(text: string): string[] {
  return text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
}

function parseProp(line: string): Prop | null {
  const colon = findValueColon(line);
  if (colon < 0) return null;
  const [rawName, ...rawParams] = line.slice(0, colon).split(";");
  const params: Record<string, string> = {};
  for (const p of rawParams) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: (rawName ?? "").toUpperCase(), params, value: line.slice(colon + 1) };
}

/** The first colon outside a quoted parameter value. */
function findValueColon(line: string): number {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') quoted = !quoted;
    else if (line[i] === ":" && !quoted) return i;
  }
  return -1;
}

function unescapeText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

function parseTime(value: string, params: Record<string, string>, fallbackZone: string): WallTime | null {
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (date) {
    return { wall: Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3])), zone: fallbackZone, allDay: true };
  }
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!dt) return null;
  const wall = Date.UTC(Number(dt[1]), Number(dt[2]) - 1, Number(dt[3]), Number(dt[4]), Number(dt[5]), Number(dt[6]));
  if (dt[7] === "Z") return { wall, zone: "UTC", allDay: false };
  return { wall, zone: zoneFor(params.TZID, fallbackZone), allDay: false };
}

/** The IANA zone for a TZID: as is, from an Outlook/Windows name, or the fallback. */
function zoneFor(tzid: string | undefined, fallbackZone: string): string {
  if (!tzid) return fallbackZone;
  const name = tzid.replace(/^"(.*)"$/, "$1");
  if (isValidTimeZone(name)) return name;
  const mapped = ianaFromWindowsZone(name);
  return mapped && isValidTimeZone(mapped) ? mapped : fallbackZone;
}

function instant(t: WallTime): number {
  return wallToInstant(t.wall, t.zone);
}

function parseDuration(value: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!m) return null;
  const sign = m[1] === "-" ? -1 : 1;
  const n = (x: string | undefined): number => Number(x ?? 0);
  const [w, d, h, mi, s] = [n(m[2]), n(m[3]), n(m[4]), n(m[5]), n(m[6])];
  return sign * ((((w * 7 + d) * 24 + h) * 60 + mi) * 60 + s) * 1000;
}

function parseEvents(text: string, fallbackZone: string): RawEvent[] {
  const events: RawEvent[] = [];
  let current: Prop[] | null = null;
  let depth = 0;
  for (const line of unfold(text)) {
    const upper = line.toUpperCase();
    if (upper === "BEGIN:VEVENT") {
      current = [];
      depth = 0;
      continue;
    }
    if (!current) continue;
    if (upper.startsWith("BEGIN:")) depth++;
    else if (upper.startsWith("END:") && depth > 0) depth--;
    else if (upper === "END:VEVENT") {
      const event = toRawEvent(current, fallbackZone);
      if (event) events.push(event);
      current = null;
    } else if (depth === 0) {
      const prop = parseProp(line);
      if (prop) current.push(prop);
    }
  }
  return events;
}

function toRawEvent(props: Prop[], fallbackZone: string): RawEvent | null {
  const get = (name: string): Prop | undefined => props.find((p) => p.name === name);
  const dtstart = get("DTSTART");
  const start = dtstart && parseTime(dtstart.value, dtstart.params, fallbackZone);
  if (!start) return null;
  let durationMs = start.allDay ? DAY_MS : 0;
  const dtend = get("DTEND");
  const end = dtend && parseTime(dtend.value, dtend.params, fallbackZone);
  if (end) durationMs = Math.max(0, instant(end) - instant(start));
  else {
    const duration = get("DURATION");
    const parsed = duration && parseDuration(duration.value);
    if (parsed) durationMs = parsed;
  }
  const exdates = new Set<number>();
  for (const p of props.filter((x) => x.name === "EXDATE")) {
    for (const v of p.value.split(",")) {
      const t = parseTime(v.trim(), p.params, start.zone === "UTC" ? fallbackZone : start.zone);
      if (t) exdates.add(instant(t));
    }
  }
  const rruleProp = get("RRULE");
  const rrule = rruleProp
    ? Object.fromEntries(
        rruleProp.value.split(";").map((part) => {
          const [k, v] = part.split("=");
          return [(k ?? "").toUpperCase(), (v ?? "").toUpperCase()];
        }),
      )
    : undefined;
  const recurrence = get("RECURRENCE-ID");
  const recurrenceTime = recurrence && parseTime(recurrence.value, recurrence.params, start.zone);
  return {
    uid: get("UID")?.value ?? `${get("SUMMARY")?.value ?? ""}@${start.wall}`,
    title: unescapeText(get("SUMMARY")?.value ?? "(無題)").trim() || "(無題)",
    location: get("LOCATION") ? unescapeText(get("LOCATION")!.value).trim() || undefined : undefined,
    start,
    durationMs,
    rrule,
    exdates,
    recurrenceId: recurrenceTime ? instant(recurrenceTime) : undefined,
    cancelled: (get("STATUS")?.value ?? "").toUpperCase() === "CANCELLED",
  };
}

function addMonths(wall: number, months: number): number | null {
  const d = new Date(wall);
  const target = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()),
  );
  // Feb 30 and the like don't exist; RFC 5545 skips them.
  return target.getUTCDate() === d.getUTCDate() ? target.getTime() : null;
}

/** Wall start times of every occurrence up to `untilInstant`, in order. */
function occurrences(event: RawEvent, untilInstant: number): number[] {
  const rule = event.rrule;
  const first = event.start.wall;
  if (!rule) return [first];
  const freq = rule.FREQ;
  const interval = Math.max(1, Number(rule.INTERVAL ?? 1) || 1);
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity;
  const untilTime = rule.UNTIL ? parseTime(rule.UNTIL, {}, event.start.zone) : null;
  const until = Math.min(untilInstant, untilTime ? instant(untilTime) + (untilTime.allDay ? DAY_MS - 1 : 0) : Infinity);
  const out: number[] = [];
  const push = (wall: number): boolean => {
    if (wall < first) return true;
    if (wallToInstant(wall, event.start.zone) > until || out.length >= count) return false;
    out.push(wall);
    return true;
  };

  if (freq === "WEEKLY") {
    const days = (rule.BYDAY ? rule.BYDAY.split(",") : [WEEKDAYS[new Date(first).getUTCDay()]!])
      .map((d) => WEEKDAYS.indexOf(d.slice(-2)))
      .filter((d) => d >= 0)
      .sort((a, b) => a - b);
    const weekStart = first - new Date(first).getUTCDay() * DAY_MS;
    for (let week = 0; week < MAX_OCCURRENCES; week++) {
      for (const day of days) {
        if (!push(weekStart + (week * interval * 7 + day) * DAY_MS)) return out;
      }
    }
    return out;
  }
  for (let i = 0; i < MAX_OCCURRENCES; i++) {
    let wall: number | null;
    if (freq === "DAILY") wall = first + i * interval * DAY_MS;
    else if (freq === "MONTHLY") wall = addMonths(first, i * interval);
    else if (freq === "YEARLY") wall = addMonths(first, i * interval * 12);
    else return [first];
    if (wall !== null && !push(wall)) return out;
  }
  return out;
}

/** Every occurrence overlapping [from, to), sorted by start. */
export function eventsFromIcs(text: string, opts: { from: Date; to: Date; timeZone: string; source: string }): CalendarEvent[] {
  const raw = parseEvents(text, opts.timeZone);
  const from = opts.from.getTime();
  const to = opts.to.getTime();
  const moved = new Map<string, Set<number>>();
  for (const e of raw) {
    if (e.recurrenceId === undefined) continue;
    if (!moved.has(e.uid)) moved.set(e.uid, new Set());
    moved.get(e.uid)!.add(e.recurrenceId);
  }
  const result: CalendarEvent[] = [];
  for (const e of raw) {
    if (e.cancelled) continue;
    const walls = e.recurrenceId !== undefined ? [e.start.wall] : occurrences(e, to);
    for (const wall of walls) {
      const start = wallToInstant(wall, e.start.zone);
      if (e.recurrenceId === undefined && (e.exdates.has(start) || moved.get(e.uid)?.has(start))) continue;
      const end = e.start.allDay
        ? wallToInstant(wall + Math.max(e.durationMs, DAY_MS), e.start.zone)
        : start + e.durationMs;
      if (end <= from || start >= to) continue;
      result.push({
        key: `${e.uid}@${start}`,
        title: e.title,
        start: new Date(start),
        end: new Date(end),
        allDay: e.start.allDay,
        location: e.location,
        source: opts.source,
      });
    }
  }
  return result.sort((a, b) => a.start.getTime() - b.start.getTime());
}
