#!/usr/bin/env node
import { Command } from "commander";
import { registerApprovalCommands } from "./commands/approvalCommands.js";
import { registerCalendarCommands } from "./commands/calendarCommands.js";
import { registerDaemonCommands } from "./commands/daemonCommands.js";
import { registerScreenCommands } from "./commands/screenCommands.js";
import { registerSetupCommands } from "./commands/setupCommands.js";
import { registerTaskCommands } from "./commands/taskCommands.js";

function buildProgram(): Command {
  const program = new Command();
  program
    .name("keitra")
    .description("Terminal manager for AI coding agents")
    .version("0.1.0")
    .addHelpText("after", "\nRun `keitra` without a command to talk to the secretary (`keitra tui` for the task cards).");

  registerSetupCommands(program);
  registerTaskCommands(program);
  registerApprovalCommands(program);
  registerDaemonCommands(program);
  registerScreenCommands(program);
  registerCalendarCommands(program);
  return program;
}

// Plain `keitra` runs the default command, `start` (the secretary chat).
buildProgram().parseAsync(process.argv);
