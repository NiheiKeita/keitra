import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { minimatch } from "minimatch";
import { hostGit } from "../git/hostGit.js";
import { ensureWithinRoot } from "../security/pathGuard.js";
import {
  CONTAINER_IN,
  CONTAINER_OUT,
  CONTAINER_WORKSPACE,
  type CommandResult,
  type ContainerRuntime,
  type Mount,
} from "./containerRuntime.js";

export interface ExchangeDirs {
  root: string;
  /** Mounted read-only at /in. */
  inDir: string;
  /** Mounted read-write at /out. Whatever appears here is untrusted. */
  outDir: string;
}

export class ExchangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExchangeError";
  }
}

export interface SeedResult {
  bundlePath: string;
  baseCommit: string;
}

export type ExportResult =
  | { kind: "bundle"; bundlePath: string; headCommit: string; commitCount: number }
  | { kind: "no_changes" }
  | { kind: "uncommitted"; files: string[] };

export interface ImportResult {
  ref: string;
  headCommit: string;
}

const SEED_BUNDLE = "seed.bundle";
const RESULT_BUNDLE = "result.bundle";
const STAGE_DIR = "stage";

/** Commands sent into the container are fixed arrays; the only free text is git refs we built. */
function assertSafeRef(ref: string): void {
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith("-") || ref.includes("..")) {
    throw new ExchangeError(`unsafe git ref: ${ref}`);
  }
}

/**
 * Moves code between the host and a worker container without sharing a
 * git directory:
 *
 * - in:  the host bundles the base branch, the container clones from it.
 *        No host path, git config or untracked file is visible inside.
 * - out: the container bundles its new commits, the host verifies the
 *        bundle and fetches it into refs/keitra/incoming/<task>.
 *        A bundle is plain data, so no container-side hook or config runs
 *        on the host.
 */
export class WorkspaceExchange {
  constructor(
    private readonly runtime: ContainerRuntime,
    private readonly exchangeRoot: string,
  ) {}

  dirsFor(taskId: string): ExchangeDirs {
    const root = join(this.exchangeRoot, taskId);
    ensureWithinRoot(root, this.exchangeRoot);
    const inDir = join(root, "in");
    const outDir = join(root, "out");
    mkdirSync(inDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    // The container user (uid 1000) must be able to write the result bundle
    // even when the host user has another uid (common on Linux).
    chmodSync(outDir, 0o777);
    return { root, inDir, outDir };
  }

  /** The verify container gets /out read-only: it only reads the result bundle. */
  mountsFor(taskId: string, opts: { outReadOnly?: boolean } = {}): Mount[] {
    const dirs = this.dirsFor(taskId);
    return [
      { hostPath: dirs.inDir, containerPath: CONTAINER_IN, readOnly: true },
      { hostPath: dirs.outDir, containerPath: CONTAINER_OUT, readOnly: opts.outReadOnly ?? false },
    ];
  }

  /**
   * Builds the verify container's /workspace from the same seed plus the
   * worker's result bundle, checked out detached at the result head.
   */
  async seedVerifyWorkspace(containerName: string, opts: { baseBranch: string; headCommit: string }): Promise<void> {
    assertSafeRef(opts.baseBranch);
    if (!/^[0-9a-f]{40,64}$/.test(opts.headCommit)) {
      throw new ExchangeError(`invalid head commit: ${opts.headCommit}`);
    }
    const ws = CONTAINER_WORKSPACE;
    const steps: string[][] = [
      ["git", "clone", "--branch", opts.baseBranch, `${CONTAINER_IN}/${SEED_BUNDLE}`, ws],
      ["git", "-C", ws, "remote", "remove", "origin"],
      ["git", "-C", ws, "fetch", "--no-tags", `${CONTAINER_OUT}/${RESULT_BUNDLE}`, "HEAD"],
      ["git", "-C", ws, "checkout", "--detach", opts.headCommit],
    ];
    for (const step of steps) {
      await this.runtime.execOrThrow(containerName, step, { workdir: "/" });
    }
  }

  /** Host directory whose `.keitra/` subfolder is copied into the workspace by injectKeitraFiles. */
  stagingDirFor(taskId: string): string {
    const dir = join(this.dirsFor(taskId).inDir, STAGE_DIR);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  cleanup(taskId: string): void {
    const root = join(this.exchangeRoot, taskId);
    ensureWithinRoot(root, this.exchangeRoot);
    rmSync(root, { recursive: true, force: true });
  }

  async createSeedBundle(repoPath: string, baseBranch: string, taskId: string): Promise<SeedResult> {
    assertSafeRef(baseBranch);
    const baseCommit = (await hostGit(repoPath, ["rev-parse", "--verify", `${baseBranch}^{commit}`])).trim();
    const bundlePath = join(this.dirsFor(taskId).inDir, SEED_BUNDLE);
    await hostGit(repoPath, ["bundle", "create", bundlePath, `refs/heads/${baseBranch}`]);
    return { bundlePath, baseCommit };
  }

  async seedWorkspace(
    containerName: string,
    opts: { baseBranch: string; branchName: string; gitName: string; gitEmail: string },
  ): Promise<void> {
    assertSafeRef(opts.baseBranch);
    assertSafeRef(opts.branchName);
    const ws = CONTAINER_WORKSPACE;
    const steps: string[][] = [
      ["git", "clone", "--branch", opts.baseBranch, `${CONTAINER_IN}/${SEED_BUNDLE}`, ws],
      ["git", "-C", ws, "remote", "remove", "origin"],
      ["git", "-C", ws, "switch", "-c", opts.branchName],
      ["git", "-C", ws, "config", "user.name", opts.gitName],
      ["git", "-C", ws, "config", "user.email", opts.gitEmail],
      // Injected task files must never end up in the agent's commits.
      ["sh", "-c", `printf '%s\\n' '.keitra/task.md' '.keitra/runtime-instructions.md' '.keitra/skills/' >> ${ws}/.git/info/exclude`],
    ];
    for (const step of steps) {
      await this.runtime.execOrThrow(containerName, step, { workdir: "/" });
    }
  }

  /** Copies `<stagingDir>/.keitra/*` (written on the host) into /workspace/.keitra/. */
  async injectKeitraFiles(containerName: string): Promise<void> {
    await this.runtime.execOrThrow(containerName, ["mkdir", "-p", `${CONTAINER_WORKSPACE}/.keitra`]);
    await this.runtime.execOrThrow(containerName, [
      "cp",
      "-R",
      `${CONTAINER_IN}/${STAGE_DIR}/.keitra/.`,
      `${CONTAINER_WORKSPACE}/.keitra/`,
    ]);
  }

  /**
   * Removes tracked files matching forbidden_paths from the container's
   * working tree and marks them skip-worktree, so the agent can't read them
   * and their absence doesn't show up as a deletion in its commits.
   */
  async hideForbiddenFiles(containerName: string, patterns: readonly string[]): Promise<string[]> {
    if (patterns.length === 0) return [];
    const listed = await this.runtime.execOrThrow(containerName, ["git", "ls-files", "-z"]);
    const files = listed.stdout
      .split("\0")
      .filter(Boolean)
      .filter((file) => patterns.some((pattern) => minimatch(file, pattern, { dot: true })));
    if (files.length === 0) return [];
    await this.runtime.execOrThrow(containerName, ["git", "update-index", "--skip-worktree", "--", ...files]);
    await this.runtime.execOrThrow(containerName, ["rm", "-f", "--", ...files]);
    return files;
  }

  async runSetupCommand(containerName: string, command: string): Promise<CommandResult> {
    return this.runtime.exec(containerName, ["sh", "-lc", command]);
  }

  /** Bundles the container's new commits into /out. Refuses to guess about uncommitted work. */
  async exportResult(containerName: string, baseCommit: string): Promise<ExportResult> {
    if (!/^[0-9a-f]{40,64}$/.test(baseCommit)) {
      throw new ExchangeError(`invalid base commit: ${baseCommit}`);
    }
    const status = await this.runtime.execOrThrow(containerName, ["git", "status", "--porcelain", "-z"]);
    const dirty = status.stdout
      .split("\0")
      .filter(Boolean)
      .map((entry) => entry.slice(3));
    if (dirty.length > 0) {
      return { kind: "uncommitted", files: dirty };
    }
    const count = await this.runtime.execOrThrow(containerName, [
      "git",
      "rev-list",
      "--count",
      `${baseCommit}..HEAD`,
    ]);
    const commitCount = Number(count.stdout.trim());
    if (!Number.isFinite(commitCount) || commitCount === 0) {
      return { kind: "no_changes" };
    }
    const head = await this.runtime.execOrThrow(containerName, ["git", "rev-parse", "HEAD"]);
    await this.runtime.execOrThrow(containerName, ["rm", "-f", `${CONTAINER_OUT}/${RESULT_BUNDLE}`]);
    await this.runtime.execOrThrow(containerName, [
      "git",
      "bundle",
      "create",
      `${CONTAINER_OUT}/${RESULT_BUNDLE}`,
      `${baseCommit}..HEAD`,
    ]);
    return {
      kind: "bundle",
      bundlePath: join(this.exchangeRootFor(containerName), RESULT_BUNDLE),
      headCommit: head.stdout.trim(),
      commitCount,
    };
  }

  /**
   * Verifies the result bundle and fetches it into refs/keitra/incoming/<taskId>
   * on the host. Size-capped, and the head must match what the container reported.
   */
  async importResult(
    repoPath: string,
    taskId: string,
    expectedHead: string,
    maxBytes: number,
  ): Promise<ImportResult> {
    const bundlePath = join(this.dirsFor(taskId).outDir, RESULT_BUNDLE);
    if (!existsSync(bundlePath)) {
      throw new ExchangeError("result bundle is missing");
    }
    const size = statSync(bundlePath).size;
    if (size > maxBytes) {
      throw new ExchangeError(`result bundle is ${size} bytes, over the ${maxBytes} byte limit`);
    }
    if (!/^[0-9a-f]{40,64}$/.test(expectedHead)) {
      throw new ExchangeError(`invalid head commit: ${expectedHead}`);
    }
    await hostGit(repoPath, ["bundle", "verify", "--quiet", bundlePath]);
    const ref = `refs/keitra/incoming/${taskId}`;
    assertSafeRef(ref);
    await hostGit(repoPath, ["fetch", "--no-tags", "--no-write-fetch-head", bundlePath, `+HEAD:${ref}`]);
    const headCommit = (await hostGit(repoPath, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
    if (headCommit !== expectedHead) {
      await hostGit(repoPath, ["update-ref", "-d", ref]);
      throw new ExchangeError(`imported head ${headCommit} does not match ${expectedHead}`);
    }
    return { ref, headCommit };
  }

  /** The host-side path of /out is per task; the container name encodes the task. */
  private exchangeRootFor(containerName: string): string {
    const taskId = containerName.replace(/^keitra-(task|verify)-/, "");
    return this.dirsFor(taskId).outDir;
  }
}
