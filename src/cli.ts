#!/usr/bin/env node
import { Command } from "commander";
import { KeitraCore } from "./core/keitraCore.js";
import { runDoctor } from "./core/doctor.js";
import { ClaudeCodeAdapter } from "./core/agent/adapters/claudeCodeAdapter.js";
import type { SessionUpdate } from "./core/agent/acpSchemas.js";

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

program
  .command("agent:test")
  .description("Send one round-trip prompt to Claude Code over ACP")
  .argument("<message>", "message to send")
  .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
  .option("--cwd <path>", "working directory for the agent session", process.cwd())
  .action(async (message: string, opts: { dataDir?: string; cwd: string }) => {
    const core = KeitraCore.open(opts.dataDir);
    const adapter = new ClaudeCodeAdapter({ logsDir: core.paths.logsDir });
    try {
      const caps = await adapter.initialize();
      console.log(`Connected to ${caps.agentName} (protocol v${caps.protocolVersion})`);
      const { sessionId } = await adapter.newSession({ cwd: opts.cwd });
      console.log(`Session: ${sessionId}`);
      adapter.onUpdate(sessionId, (update: SessionUpdate) => {
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = (update as { content?: { text?: string } }).content;
          if (content?.text) process.stdout.write(content.text);
        }
      });
      const result = await adapter.prompt(sessionId, message);
      console.log(`\n[stopReason: ${result.stopReason}]`);
    } finally {
      await adapter.stop();
      core.close();
    }
  });

program.parseAsync(process.argv);
