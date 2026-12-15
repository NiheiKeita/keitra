import type { Command } from "commander";
import { KeitraCore } from "../core/keitraCore.js";
import { runDoctor } from "../core/doctor.js";
import { ClaudeCodeAdapter } from "../core/agent/adapters/claudeCodeAdapter.js";
import type { SessionUpdate } from "../core/agent/acpSchemas.js";
import { ContainerRuntime, CONTAINER_WORKSPACE, containerNameFor } from "../core/container/containerRuntime.js";
import { selectAuthEnv } from "../core/container/containerEnv.js";
import { agentCommandInContainer } from "../core/container/containerAgent.js";
import { dockerAvailable, writeRepositoryConfig } from "../runtime/repoInit.js";

/** Streams the agent's reply text to stdout as it arrives. */
function printAgentText(adapter: ClaudeCodeAdapter, sessionId: string): void {
  adapter.onUpdate(sessionId, (update: SessionUpdate) => {
    if (update.sessionUpdate === "agent_message_chunk") {
      const content = (update as { content?: { text?: string } }).content;
      if (content?.text) process.stdout.write(content.text);
    }
  });
}

/** Setup and diagnostics: init, doctor, agent:test, container:test. */
export function registerSetupCommands(program: Command): void {
  program
    .command("init")
    .description("Initialize the Keitra data directory and database")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .option("--repo <path>", "also write <repo>/.keitra/repository.yaml if it doesn't exist")
    .option("--runtime <runtime>", "host or container (default: container when Docker answers, else host)")
    .action((opts: { dataDir?: string; repo?: string; runtime?: string }) => {
      const core = KeitraCore.init(opts.dataDir);
      console.log(`Initialized Keitra data directory at ${core.paths.dataDir}`);
      console.log(`Database: ${core.paths.dbPath}`);
      console.log(`Config:   ${core.paths.configPath}`);
      core.close();
      if (!opts.repo) return;
      if (opts.runtime && opts.runtime !== "host" && opts.runtime !== "container") {
        console.error("--runtime must be host or container");
        process.exitCode = 1;
        return;
      }
      const docker = dockerAvailable();
      const runtime = (opts.runtime as "host" | "container" | undefined) ?? (docker ? "container" : "host");
      const result = writeRepositoryConfig(opts.repo, runtime);
      if (result.created) {
        console.log(`Repo:     ${result.path} (runtime: ${runtime})`);
      } else {
        console.log(`Repo:     ${result.path} already exists; left as it is`);
      }
      if (runtime === "container" && !docker) {
        console.log("Docker did not answer. Start Docker before running tasks in containers.");
      } else if (runtime === "host" && docker && !opts.runtime) {
        console.log("Tip: Docker is available; `runtime: container` isolates each task in its own container.");
      }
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
        const icon = check.optional ? "!" : check.ok ? "✓" : "✗";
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
        printAgentText(adapter, sessionId);
        const result = await adapter.prompt(sessionId, message);
        console.log(`\n[stopReason: ${result.stopReason}]`);
      } finally {
        await adapter.stop();
        core.close();
      }
    });

  program
    .command("container:test")
    .description("Start a throwaway worker container and send one ACP round trip to Claude Code inside it")
    .argument("<message>", "message to send")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .option("--image <image>", "worker image (default: config container.default_image)")
    .action(async (message: string, opts: { dataDir?: string; image?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      const runtime = new ContainerRuntime();
      const name = containerNameFor(`test-${Date.now()}`);
      const containerConfig = core.config.container;
      let adapter: ClaudeCodeAdapter | null = null;
      try {
        const available = await runtime.isAvailable();
        if (!available.ok) {
          console.error(`Docker is not available: ${available.detail}`);
          process.exitCode = 1;
          return;
        }
        await runtime.create({
          name,
          image: opts.image ?? containerConfig.default_image,
          taskId: "container-test",
          mounts: [],
          network: "default",
          memory: containerConfig.memory,
          cpus: containerConfig.cpus,
          pidsLimit: containerConfig.pids_limit,
        });
        await runtime.start(name);
        console.log(`Started ${name}`);
        const forwardEnv = selectAuthEnv(containerConfig.auth_env);
        const { command, args } = agentCommandInContainer("claude-code", name, forwardEnv);
        adapter = new ClaudeCodeAdapter({ logsDir: core.paths.logsDir, command, args });
        const caps = await adapter.initialize();
        console.log(`Connected to ${caps.agentName} (protocol v${caps.protocolVersion}) inside the container`);
        const { sessionId } = await adapter.newSession({ cwd: CONTAINER_WORKSPACE });
        printAgentText(adapter, sessionId);
        const result = await adapter.prompt(sessionId, message);
        console.log(`\n[stopReason: ${result.stopReason}]`);
      } finally {
        await adapter?.stop();
        await runtime.remove(name).catch(() => undefined);
        core.close();
      }
    });
}
