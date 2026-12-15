import type { Command } from "commander";
import { KeitraCore } from "../core/keitraCore.js";
import { daemonPaths, readDaemonPid } from "../daemon/daemonClient.js";
import { CalendarService, looksAvailabilityOnly } from "../core/calendar/calendarService.js";
import { addCalendarSource, CALENDAR_PROVIDERS, checkCalendarUrl, maskCalendarUrl, type CalendarProvider } from "../core/config/calendarSetup.js";
import { createInterface } from "node:readline/promises";
import { dateTimeLabel } from "../core/calendar/timeZone.js";
import type { CalendarEvent } from "../core/calendar/calendarEvent.js";

const AVAILABILITY_ONLY_HINT =
  "All events show only as busy/予定あり: the calendar was published as availability only. " +
  "Publish it again with 'Can view titles and locations' (タイトルと場所を表示可能) or 'Can view all details' so Keitra can say what's next.";

/** "12/16 10:00", or "12/17 (all day)". */
function eventWhen(event: CalendarEvent, timeZone: string): string {
  const label = dateTimeLabel(event.start, timeZone);
  return event.allDay ? `${label.split(" ")[0]} (all day)` : label;
}

/** calendar:add and calendar:check. */
export function registerCalendarCommands(program: Command): void {
  program
    .command("calendar:check")
    .description("Read the calendars in ~/.keitra/config.yaml and list what's coming up, to check the setup")
    .option("--hours <n>", "how far ahead to look", "24")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action(async (opts: { hours: string; dataDir?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      try {
        const calendar = CalendarService.fromConfig(core.config.calendar);
        if (!calendar.configured) {
          console.log(`No calendar set up. Add one with \`keitra calendar:add outlook\` (or google / icloud), or under calendar.sources in ${core.paths.configPath}.`);
          return;
        }
        const now = new Date();
        const { events, errors } = await calendar.upcoming(now, new Date(now.getTime() + Number(opts.hours) * 3_600_000));
        for (const e of errors) console.error(`${e.source}: ${e.message}`);
        if (events.length === 0) console.log(`No events in the next ${opts.hours} hours (${calendar.timeZone}).`);
        for (const e of events) {
          console.log(`${eventWhen(e, calendar.timeZone)}  ${e.title}  [${e.source}]`);
        }
        if (looksAvailabilityOnly(events)) console.log(AVAILABILITY_ONLY_HINT);
        if (errors.length) process.exitCode = 1;
      } finally {
        core.close();
      }
    });

  program
    .command("calendar:add")
    .description("Add a published calendar (Outlook, Google, iCloud) to ~/.keitra/config.yaml and check it can be read")
    .argument("<type>", `where it comes from: ${CALENDAR_PROVIDERS.join(", ")}`)
    .argument("[url]", "the ICS address; leave it out to paste it at a prompt (keeps it out of shell history)")
    .option("--name <name>", "a label for this calendar, e.g. work")
    .option("--force", "save it even if it can't be read right now")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action(async (type: string, url: string | undefined, opts: { name?: string; force?: boolean; dataDir?: string }) => {
      if (!(CALENDAR_PROVIDERS as readonly string[]).includes(type)) {
        console.error(`Unknown calendar type "${type}". Use one of: ${CALENDAR_PROVIDERS.join(", ")} (or edit config.yaml for ics/command).`);
        process.exitCode = 1;
        return;
      }
      let address = url;
      if (!address) {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          address = (await rl.question("ICSのアドレスを貼り付けてEnter (ICS address): ")).trim();
        } finally {
          rl.close();
        }
      }
      let checked: string;
      try {
        checked = checkCalendarUrl(address ?? "");
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
      const core = KeitraCore.open(opts.dataDir);
      try {
        const label = `${type} (${maskCalendarUrl(checked)})`;
        // Read it before saving, so a mistyped address doesn't sit in the config failing every few minutes.
        const calendar = CalendarService.fromConfig({
          ...core.config.calendar,
          sources: [{ type: type as CalendarProvider, url: checked, ...(opts.name ? { name: opts.name } : {}) }],
        });
        const now = new Date();
        const { events, errors } = await calendar.upcoming(now, new Date(now.getTime() + 7 * 24 * 3_600_000));
        if (errors.length && !opts.force) {
          for (const e of errors) console.error(`Couldn't read ${label}: ${e.message}`);
          console.error("Not saved. Check that you copied the ICS link (not the HTML one) and that the calendar is still published.");
          console.error("To save it anyway, run again with --force.");
          process.exitCode = 1;
          return;
        }
        const result = addCalendarSource(core.paths.configPath, core.paths.dataDir, {
          type: type as CalendarProvider,
          url: checked,
          name: opts.name,
        });
        console.log(result.added ? `Added ${label} to ${core.paths.configPath}.` : `${label} is already set up.`);
        if (errors.length) {
          console.log("Saved without reading it (--force).");
        } else if (events.length === 0) {
          console.log(`Read it, and there are no events in the next 7 days (${calendar.timeZone}).`);
        } else {
          console.log(`Read it: ${events.length} events in the next 7 days. Next up:`);
          for (const e of events.slice(0, 3)) {
            console.log(`  ${eventWhen(e, calendar.timeZone)}  ${e.title}`);
          }
          if (looksAvailabilityOnly(events)) console.log(AVAILABILITY_ONLY_HINT);
        }
        if (readDaemonPid(daemonPaths(core.paths.dataDir))) {
          console.log("keitrad is running: restart it to pick this up (`keitra daemon stop`, then `keitra`).");
        }
      } finally {
        core.close();
      }
    });
}
