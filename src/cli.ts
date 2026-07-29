#!/usr/bin/env node
import { Command } from "commander";
import { KeitraCore } from "./core/keitraCore.js";
import { runDoctor } from "./core/doctor.js";

const program = new Command();

program.name("keitra").description("Terminal manager for AI coding agents").version("0.1.0");

program
  .command("init")
  .description("Initialize the Keitra data directory and database")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((opts: { dataDir?: string }) => {
    const core = KeitraCore.init(opts.dataDir);
    console.log(`Initialized Keitra data directory at ${core.paths.dataDir}`);
    console.log(`Database: ${core.paths.dbPath}`);
    console.log(`Config:   ${core.paths.configPath}`);
    core.close();
  });

program
  .command("doctor")
  .description("Check that the environment is ready to run Keitra")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .action((opts: { dataDir?: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const checks = runDoctor(core.paths.dbPath);
    core.close();
    let allOk = true;
    for (const check of checks) {
      const icon = check.ok ? "✓" : "✗";
      console.log(`${icon} ${check.name}: ${check.detail}`);
      if (!check.ok) allOk = false;
    }
    process.exitCode = allOk ? 0 : 1;
  });

program.parseAsync(process.argv);
