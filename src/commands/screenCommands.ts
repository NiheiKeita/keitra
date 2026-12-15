import type { Command } from "commander";
import React from "react";
import { KeitraCore } from "../core/keitraCore.js";
import { CalendarService } from "../core/calendar/calendarService.js";
import { clockTime } from "../core/calendar/timeZone.js";
import { chatUnavailableReason, registerRepo, sendToSecretary } from "../runtime/chatSession.js";
import { ensureDaemon } from "../runtime/daemonControl.js";
import { DEFAULT_SKILLS_DIR } from "./shared.js";

const ENTER_ALT_SCREEN = "\x1B[?1049h\x1B[2J\x1B[H";
const EXIT_ALT_SCREEN = "\x1B[?1000l\x1B[?1006l\x1B[?25h\x1B[2J\x1B[H\x1B[?1049l";

let isTuiFullScreen = false;

function enterTuiFullScreen(): void {
  if (!process.stdout.isTTY || isTuiFullScreen) return;

  process.stdout.write(ENTER_ALT_SCREEN);
  isTuiFullScreen = true;
}

function leaveTuiFullScreen(): void {
  if (!process.stdout.isTTY || !isTuiFullScreen) return;

  process.stdout.write(EXIT_ALT_SCREEN);
  isTuiFullScreen = false;
}

async function launchTui(opts: { dataDir?: string; repoPath: string }): Promise<void> {
  const core = KeitraCore.open(opts.dataDir);
  enterTuiFullScreen();
  process.once("exit", leaveTuiFullScreen);
  try {
    const { render } = await import("ink");
    const { App } = await import("../tui/App.js");
    // incrementalRendering rewrites only the lines that changed instead of
    // erasing and redrawing the whole frame, which removes most flicker.
    const instance = render(React.createElement(App, { core, repoPath: opts.repoPath }), {
      incrementalRendering: true,
    });
    await instance.waitUntilExit();
  } finally {
    process.off("exit", leaveTuiFullScreen);
    leaveTuiFullScreen();
    core.close();
  }
}

/** `keitra` on its own: straight into the conversation with the secretary, like `claude`. */
async function launchChat(opts: { dataDir?: string; skillsDir: string; repoPath: string }): Promise<void> {
  const core = KeitraCore.open(opts.dataDir, opts.skillsDir);
  const repo = registerRepo(core, opts.repoPath);
  process.stdout.write("Keitraを起動しています…\r");
  const daemon = await ensureDaemon({
    dataDir: core.paths.dataDir,
    skillsDir: opts.skillsDir,
    explicitDataDir: opts.dataDir,
  });
  process.stdout.write("\x1b[2K\r");
  const calendar = CalendarService.fromConfig(core.config.calendar);
  const nextEvent = calendar.configured
    ? async () => {
        const now = new Date();
        const { events } = await calendar.upcoming(now, new Date(now.getTime() + 6 * 3_600_000));
        const event = events.find((e) => !e.allDay && e.start.getTime() > now.getTime());
        return event ? { title: event.title, at: clockTime(event.start, calendar.timeZone), start: event.start } : null;
      }
    : undefined;
  const next: { how: "quit" | "tui" } = { how: "quit" };
  try {
    const { render } = await import("ink");
    const { ChatApp } = await import("../tui/ChatApp.js");
    const instance = render(
      React.createElement(ChatApp, {
        core,
        repoName: repo?.name ?? null,
        unavailable: chatUnavailableReason(daemon),
        nextEvent,
        send: (text: string) => sendToSecretary(core, text, repo?.path ?? null),
        onExit: (how: "quit" | "tui") => {
          next.how = how;
        },
      }),
      { exitOnCtrlC: false },
    );
    await instance.waitUntilExit();
  } finally {
    core.close();
  }
  if (next.how === "tui") {
    await launchTui({ dataDir: opts.dataDir, repoPath: repo?.path ?? opts.repoPath });
    return;
  }
  console.log("秘書とタスクは裏で動き続けます。止めるときは keitra daemon stop。");
}

/** The two full-screen views: the chat (plain `keitra`) and the task cards (`keitra tui`). */
export function registerScreenCommands(program: Command): void {
  program
    .command("start", { isDefault: true })
    .description("Talk to the secretary (what plain `keitra` does); starts keitrad if needed")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .option("--skills-dir <path>", "override the skills directory", DEFAULT_SKILLS_DIR)
    .option("--repo-path <path>", "where you are working (default: cwd)", process.cwd())
    .action(launchChat);

  program
    .command("tui")
    .description("Launch the interactive TUI")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .option("--repo-path <path>", "repository path (default: cwd)", process.cwd())
    .action(launchTui);
}
