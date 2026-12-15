import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isMap, isSeq, parseDocument, stringify } from "yaml";
import { defaultConfig, parseConfig } from "./configLoader.js";

export type CalendarProvider = "google" | "outlook" | "icloud";

export const CALENDAR_PROVIDERS: readonly CalendarProvider[] = ["outlook", "google", "icloud"];

export interface AddCalendarResult {
  /** False when the same address is already there. */
  added: boolean;
  count: number;
}

/** "outlook.office365.com/…" — enough to tell calendars apart without showing the secret part. */
export function maskCalendarUrl(url: string): string {
  try {
    const u = new URL(url.replace(/^webcal:/, "https:"));
    return `${u.host}/…`;
  } catch {
    return "(address)";
  }
}

/** The trimmed address, or throws with what's wrong with it (e.g. the HTML link was copied). */
export function checkCalendarUrl(raw: string): string {
  const url = raw.trim();
  if (!/^(https|webcal):\/\//.test(url)) {
    throw new Error("The address should start with https:// or webcal:// (the ICS link, not the HTML one).");
  }
  if (/\.html(\?|$)/.test(url)) {
    throw new Error("That is the HTML link. Copy the ICS link instead (it ends in .ics).");
  }
  return url;
}

/**
 * Adds a published-calendar address to calendar.sources in the user's
 * ~/.keitra/config.yaml, keeping their comments and layout, and checks the
 * whole file still loads before writing it.
 */
export function addCalendarSource(
  configPath: string,
  dataDir: string,
  source: { type: CalendarProvider; url: string; name?: string },
): AddCalendarResult {
  const url = checkCalendarUrl(source.url);
  const text = existsSync(configPath) ? readFileSync(configPath, "utf-8") : "";
  const doc = parseDocument(text.trim() ? text : stringify(defaultConfig(dataDir)));
  if (doc.errors.length) throw new Error(`${configPath} could not be read: ${doc.errors[0]!.message}`);
  if (!isMap(doc.contents)) throw new Error(`${configPath} should be a YAML mapping.`);

  const entry: Record<string, string> = { type: source.type, url };
  if (source.name) entry.name = source.name;

  const sources = doc.getIn(["calendar", "sources"]);
  if (isSeq(sources)) {
    // The default config writes `sources: []`; switch it to a normal list.
    sources.flow = false;
    const already = sources.items.some((item) => isMap(item) && item.get("url") === url);
    if (already) return { added: false, count: sources.items.length };
    doc.addIn(["calendar", "sources"], doc.createNode(entry));
  } else {
    doc.setIn(["calendar", "sources"], doc.createNode([entry]));
  }

  const next = doc.toString();
  const config = parseConfig(next);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, next, { encoding: "utf-8", mode: 0o600 });
  return { added: true, count: config.calendar.sources.length };
}

