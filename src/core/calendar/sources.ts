import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { CalendarEvent, CalendarSource } from "./calendarEvent.js";
import { eventsFromIcs } from "./ics.js";

const MAX_ICS_BYTES = 10 * 1024 * 1024;

/**
 * An .ics file or URL: Google Calendar's "secret address in iCal format",
 * an Outlook/iCloud published calendar, or a file another tool exports.
 * The URL acts like a password, so it only ever lives in the user's own
 * ~/.keitra/config.yaml and is never shown to the secretary.
 */
export class IcsCalendarSource implements CalendarSource {
  constructor(
    readonly name: string,
    private readonly location: { url: string } | { path: string },
    private readonly timeZone: string,
    private readonly fetchText: (url: string) => Promise<string> = fetchIcs,
  ) {}

  async events(from: Date, to: Date): Promise<CalendarEvent[]> {
    const text = "url" in this.location ? await this.fetchText(this.location.url) : await readFile(this.location.path, "utf8");
    return eventsFromIcs(text, { from, to, timeZone: this.timeZone, source: this.name });
  }
}

async function fetchIcs(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "follow" });
  if (!response.ok) throw new Error(`calendar fetch failed: HTTP ${response.status}`);
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_ICS_BYTES) throw new Error("calendar is too large");
  const text = await response.text();
  if (text.length > MAX_ICS_BYTES) throw new Error("calendar is too large");
  return text;
}

const CommandEventSchema = z.object({
  title: z.string(),
  start: z.string(),
  end: z.string().optional(),
  all_day: z.boolean().optional(),
  location: z.string().optional(),
  id: z.string().optional(),
});

/**
 * Any host command that prints a JSON array of
 * {title, start, end?, all_day?, location?, id?} (ISO 8601 times), e.g. a
 * small script around icalBuddy on macOS or gcalcli. "{from}" and "{to}" in
 * args are replaced by ISO times. Only definable in ~/.keitra/config.yaml.
 */
export class CommandCalendarSource implements CalendarSource {
  constructor(
    readonly name: string,
    private readonly command: string,
    private readonly args: string[],
    private readonly timeoutSeconds: number,
  ) {}

  async events(from: Date, to: Date): Promise<CalendarEvent[]> {
    const args = this.args.map((a) => a.replaceAll("{from}", from.toISOString()).replaceAll("{to}", to.toISOString()));
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        this.command,
        args,
        { timeout: this.timeoutSeconds * 1000, maxBuffer: MAX_ICS_BYTES },
        (err, out) => (err ? reject(new Error(`calendar command failed: ${err.message}`)) : resolve(out)),
      );
    });
    return eventsFromCommandOutput(stdout, this.name, from, to);
  }
}

export function eventsFromCommandOutput(stdout: string, source: string, from: Date, to: Date): CalendarEvent[] {
  const parsed = z.array(CommandEventSchema).parse(JSON.parse(stdout));
  const out: CalendarEvent[] = [];
  for (const e of parsed) {
    const start = new Date(e.start);
    if (Number.isNaN(start.getTime())) continue;
    const end = e.end ? new Date(e.end) : new Date(start.getTime() + (e.all_day ? 86_400_000 : 0));
    if (Number.isNaN(end.getTime()) || end.getTime() < from.getTime() || start.getTime() >= to.getTime()) continue;
    out.push({
      key: `${e.id ?? e.title}@${start.getTime()}`,
      title: e.title.trim() || "(無題)",
      start,
      end,
      allDay: Boolean(e.all_day),
      location: e.location,
      source,
    });
  }
  return out.sort((a, b) => a.start.getTime() - b.start.getTime());
}
