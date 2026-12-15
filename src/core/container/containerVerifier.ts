import { minimatch } from "minimatch";
import type { Task } from "../domain/task.js";
import type { RepositoryConfig } from "../config/repositoryConfig.js";
import type { KeitraConfig } from "../config/configLoader.js";
import type { EventRepository } from "../db/repositories/eventRepository.js";
import type { CommandRepository } from "../db/repositories/commandRepository.js";
import type { ContainerRepository } from "../db/repositories/containerRepository.js";
import { hostGit } from "../git/hostGit.js";
import { incomingDiff } from "./incomingResult.js";
import { maskSecrets } from "../security/secretMasking.js";
import { ContainerError, type CommandResult, type ContainerRuntime } from "./containerRuntime.js";
import { ExchangeError, type WorkspaceExchange } from "./workspaceExchange.js";

/** Kept short: it goes into the agent's retry prompt and the summary. */
const OUTPUT_TAIL_CHARS = 4000;

export interface TestOutcome {
  command: string;
  passed: boolean;
  exitCode: number;
  /** Last part of stdout+stderr, secrets masked. */
  outputTail: string;
}

export type VerificationReport =
  | { kind: "no_changes" }
  | { kind: "uncommitted"; files: string[] }
  | { kind: "rejected"; reason: string }
  | {
      kind: "verified";
      ref: string;
      baseCommit: string;
      headCommit: string;
      commitCount: number;
      changedFiles: string[];
      forbiddenFilesChanged: string[];
      test: TestOutcome | null;
      /** base..head as unified diff, for reviewers. Cut at MAX_DIFF_BYTES. */
      diff: string;
    };

const MAX_DIFF_BYTES = 200_000;

/** True when another turn by the same worker could plausibly fix it. */
export function isRetriable(report: VerificationReport): boolean {
  if (report.kind === "uncommitted") return true;
  if (report.kind !== "verified") return false;
  return report.forbiddenFilesChanged.length === 0 && report.test !== null && !report.test.passed;
}

export function verifyContainerNameFor(taskId: string): string {
  return `keitra-verify-${taskId}`;
}

function tail(result: CommandResult): string {
  const text = `${result.stdout}\n${result.stderr}`.trim();
  return maskSecrets(text.length > OUTPUT_TAIL_CHARS ? text.slice(-OUTPUT_TAIL_CHARS) : text);
}

/**
 * The outer side's check of a container task. Nothing the worker says is
 * trusted: its commits come out as a bundle, are fetched into
 * refs/keitra/incoming/<task>, the diff is checked on the host, and the
 * test command runs again in a fresh verify container with no network.
 */
export class ContainerVerifier {
  constructor(
    private readonly runtime: ContainerRuntime,
    private readonly exchange: WorkspaceExchange,
    private readonly containers: ContainerRepository,
    private readonly events: EventRepository,
    private readonly commands: CommandRepository,
    private readonly config: KeitraConfig,
  ) {}

  async verify(task: Task, repoPath: string, repoConfig: RepositoryConfig): Promise<VerificationReport> {
    const worker = this.containers.activeWorker(task.id);
    if (!worker?.baseCommit) {
      return this.record(task, { kind: "rejected", reason: "no worker container for this task" });
    }

    const exported = await this.exchange.exportResult(worker.name, worker.baseCommit);
    if (exported.kind !== "bundle") {
      return this.record(task, exported);
    }

    let imported: { ref: string; headCommit: string };
    try {
      imported = await this.exchange.importResult(
        repoPath,
        task.id,
        exported.headCommit,
        this.config.container.max_bundle_bytes,
      );
    } catch (err) {
      // ExchangeError (size, head mismatch) or a failed `git bundle verify`.
      const reason = err instanceof ExchangeError || err instanceof Error ? err.message : String(err);
      this.events.append({ event: "BUNDLE_REJECTED", taskId: task.id, actor: "system", data: { reason } });
      return this.record(task, { kind: "rejected", reason });
    }
    this.events.append({
      event: "BUNDLE_IMPORTED",
      taskId: task.id,
      actor: "system",
      target: imported.ref,
      data: { headCommit: imported.headCommit, commitCount: exported.commitCount },
    });

    const changedFiles = (
      await hostGit(repoPath, ["diff", "--name-only", "-z", `${worker.baseCommit}..${imported.ref}`])
    )
      .split("\0")
      .filter(Boolean);
    const forbiddenFilesChanged = changedFiles.filter((file) =>
      repoConfig.forbidden_paths.some((pattern) => minimatch(file, pattern, { dot: true })),
    );

    const test =
      repoConfig.test_command && forbiddenFilesChanged.length === 0
        ? await this.runTestsInVerifyContainer(task, repoConfig, worker.image, imported.headCommit)
        : null;

    const fullDiff = await incomingDiff(repoPath, task.id, worker.baseCommit);
    const diff = fullDiff.length > MAX_DIFF_BYTES ? fullDiff.slice(0, MAX_DIFF_BYTES) : fullDiff;

    return this.record(task, {
      kind: "verified",
      diff,
      ref: imported.ref,
      baseCommit: worker.baseCommit,
      headCommit: imported.headCommit,
      commitCount: exported.commitCount,
      changedFiles,
      forbiddenFilesChanged,
      test,
    });
  }

  private async runTestsInVerifyContainer(
    task: Task,
    repoConfig: RepositoryConfig,
    image: string,
    headCommit: string,
  ): Promise<TestOutcome> {
    const command = repoConfig.test_command!;
    const name = verifyContainerNameFor(task.id);
    const network = repoConfig.container.network;
    await this.runtime.remove(name);
    await this.runtime.create({
      name,
      image,
      taskId: task.id,
      mounts: this.exchange.mountsFor(task.id, { outReadOnly: true }),
      network,
      memory: repoConfig.container.memory ?? this.config.container.memory,
      cpus: repoConfig.container.cpus ?? this.config.container.cpus,
      pidsLimit: this.config.container.pids_limit,
    });
    const record = this.containers.create({
      taskId: task.id,
      name,
      image,
      purpose: "verify",
      baseCommit: headCommit,
    });
    try {
      await this.runtime.start(name);
      this.containers.setStatus(record.id, "running");
      await this.exchange.seedVerifyWorkspace(name, { baseBranch: repoConfig.base_branch, headCommit });
      await this.exchange.hideForbiddenFiles(name, repoConfig.forbidden_paths);
      if (repoConfig.container.setup_command) {
        // Dependencies may need the network; the tests themselves never get it.
        const setup = await this.exchange.runSetupCommand(name, repoConfig.container.setup_command);
        if (setup.exitCode !== 0) {
          return this.recordTest(task, command, { ...setup, stdout: `setup_command failed\n${setup.stdout}` });
        }
      }
      if (network !== "none") {
        await this.runtime.disconnectNetwork(name);
      }
      const result = await this.runtime.exec(name, ["sh", "-lc", command]);
      return this.recordTest(task, command, result);
    } catch (err) {
      if (err instanceof ContainerError) {
        return this.recordTest(task, command, {
          stdout: "",
          stderr: err.message,
          exitCode: err.result?.exitCode ?? 1,
        });
      }
      throw err;
    } finally {
      await this.runtime.remove(name);
      this.containers.setStatus(record.id, "removed");
    }
  }

  private recordTest(task: Task, command: string, result: CommandResult): TestOutcome {
    const passed = result.exitCode === 0;
    const recorded = this.commands.record(task.id, command, result.exitCode);
    this.commands.recordTestResult(task.id, recorded.id, passed, passed ? "passed" : `exit code ${result.exitCode}`);
    this.events.append({
      event: "TEST_RESULT_RECORDED",
      taskId: task.id,
      actor: "system",
      data: { command, exitCode: result.exitCode, passed, runtime: "container" },
    });
    return { command, passed, exitCode: result.exitCode, outputTail: tail(result) };
  }

  private record(task: Task, report: VerificationReport): VerificationReport {
    const data: Record<string, unknown> = { kind: report.kind };
    if (report.kind === "uncommitted") data.files = report.files;
    if (report.kind === "rejected") data.reason = report.reason;
    if (report.kind === "verified") {
      data.headCommit = report.headCommit;
      data.commitCount = report.commitCount;
      data.changedFiles = report.changedFiles;
      data.forbiddenFilesChanged = report.forbiddenFilesChanged;
      data.testPassed = report.test ? report.test.passed : null;
    }
    this.events.append({ event: "VERIFICATION_RESULT", taskId: task.id, actor: "system", data });
    return report;
  }
}
