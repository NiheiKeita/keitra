import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContainerRuntime } from "../src/core/container/containerRuntime.js";
import { LocalDocker } from "./helpers/localDocker.js";
import { ExchangeError, WorkspaceExchange } from "../src/core/container/workspaceExchange.js";
import { branchFromIncoming, hasIncomingResult, incomingDiff, incomingRefFor } from "../src/core/container/incomingResult.js";

const execFileAsync = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

describe("WorkspaceExchange", () => {
  let root: string;
  let repoPath: string;
  let exchangeRoot: string;
  let workspace: string;
  let docker: LocalDocker;
  let exchange: WorkspaceExchange;
  const taskId = "task-1";
  const name = "keitra-task-task-1";

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "keitra-exchange-"));
    repoPath = join(root, "repo");
    exchangeRoot = join(root, "exchange");
    workspace = join(root, "workspace");
    mkdirSync(repoPath);
    await git(repoPath, "init", "-b", "main");
    await git(repoPath, "config", "user.email", "test@example.com");
    await git(repoPath, "config", "user.name", "Test");
    await git(repoPath, "remote", "add", "origin", "https://example.invalid/secret.git");
    writeFileSync(join(repoPath, "README.md"), "hello\n");
    writeFileSync(join(repoPath, ".env.production"), "TOKEN=abc\n");
    await git(repoPath, "add", ".");
    await git(repoPath, "commit", "-m", "init");
    writeFileSync(join(repoPath, "untracked-secret.txt"), "should never be copied\n");

    docker = new LocalDocker({
      "/workspace": workspace,
      "/in": join(exchangeRoot, taskId, "in"),
      "/out": join(exchangeRoot, taskId, "out"),
    });
    exchange = new WorkspaceExchange(new ContainerRuntime(docker), exchangeRoot);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function seed(): Promise<string> {
    const { baseCommit } = await exchange.createSeedBundle(repoPath, "main", taskId);
    await exchange.seedWorkspace(name, {
      baseBranch: "main",
      branchName: "keitra/task-1-fix",
      gitName: "Keitra Worker",
      gitEmail: "keitra-worker@localhost",
    });
    return baseCommit;
  }

  it("seeds a clone with no remote and none of the host's untracked files", async () => {
    const baseCommit = await seed();
    expect(await git(workspace, "rev-parse", "HEAD")).toBe(baseCommit);
    expect(await git(workspace, "branch", "--show-current")).toBe("keitra/task-1-fix");
    expect(await git(workspace, "remote")).toBe("");
    expect(existsSync(join(workspace, "untracked-secret.txt"))).toBe(false);
  });

  it("hides forbidden files without showing them as deleted", async () => {
    await seed();
    const hidden = await exchange.hideForbiddenFiles(name, [".env*"]);
    expect(hidden).toEqual([".env.production"]);
    expect(existsSync(join(workspace, ".env.production"))).toBe(false);
    expect(await git(workspace, "status", "--porcelain")).toBe("");
  });

  it("copies staged .keitra files in and keeps them out of commits", async () => {
    await seed();
    const staging = exchange.stagingDirFor(taskId);
    mkdirSync(join(staging, ".keitra", "skills"), { recursive: true });
    writeFileSync(join(staging, ".keitra", "task.md"), "# Task\n");
    await exchange.injectKeitraFiles(name);
    expect(readFileSync(join(workspace, ".keitra", "task.md"), "utf8")).toBe("# Task\n");
    expect(await git(workspace, "status", "--porcelain")).toBe("");
  });

  it("round-trips the worker's commits into refs/keitra/incoming on the host", async () => {
    const baseCommit = await seed();
    writeFileSync(join(workspace, "fix.txt"), "fixed\n");
    await git(workspace, "add", "fix.txt");
    await git(workspace, "commit", "-m", "fix");

    const exported = await exchange.exportResult(name, baseCommit);
    if (exported.kind !== "bundle") throw new Error(`expected a bundle, got ${exported.kind}`);
    expect(exported.commitCount).toBe(1);

    const imported = await exchange.importResult(repoPath, taskId, exported.headCommit, 10_000_000);
    expect(imported.ref).toBe("refs/keitra/incoming/task-1");
    expect(await git(repoPath, "show", `${imported.ref}:fix.txt`)).toBe("fixed");
    // The host checkout itself is untouched.
    expect(await git(repoPath, "rev-parse", "main")).toBe(baseCommit);
  });

  it("reports uncommitted work and no-op runs instead of bundling", async () => {
    const baseCommit = await seed();
    expect(await exchange.exportResult(name, baseCommit)).toEqual({ kind: "no_changes" });
    writeFileSync(join(workspace, "draft.txt"), "wip\n");
    expect(await exchange.exportResult(name, baseCommit)).toEqual({ kind: "uncommitted", files: ["draft.txt"] });
  });

  it("rejects a bundle whose head does not match, and one over the size limit", async () => {
    const baseCommit = await seed();
    writeFileSync(join(workspace, "fix.txt"), "fixed\n");
    await git(workspace, "add", "fix.txt");
    await git(workspace, "commit", "-m", "fix");
    const exported = await exchange.exportResult(name, baseCommit);
    if (exported.kind !== "bundle") throw new Error("expected a bundle");

    await expect(exchange.importResult(repoPath, taskId, baseCommit, 10_000_000)).rejects.toBeInstanceOf(
      ExchangeError,
    );
    await expect(git(repoPath, "rev-parse", "--verify", "refs/keitra/incoming/task-1")).rejects.toThrow();
    await expect(exchange.importResult(repoPath, taskId, exported.headCommit, 10)).rejects.toThrow(
      /byte limit/,
    );
  });

  it("refuses unsafe branch names", async () => {
    await expect(exchange.createSeedBundle(repoPath, "main;rm -rf /", taskId)).rejects.toThrow();
  });
});

describe("incoming results", () => {
  it("diffs and branches from refs/keitra/incoming without touching the checkout", async () => {
    const root = mkdtempSync(join(tmpdir(), "keitra-incoming-"));
    try {
      await git(root, "init", "-b", "main");
      await git(root, "config", "user.email", "test@example.com");
      await git(root, "config", "user.name", "Test");
      writeFileSync(join(root, "a.txt"), "1\n");
      await git(root, "add", ".");
      await git(root, "commit", "-m", "base");
      const base = await git(root, "rev-parse", "HEAD");
      await git(root, "switch", "-c", "work");
      writeFileSync(join(root, "a.txt"), "2\n");
      await git(root, "commit", "-am", "change");
      await git(root, "update-ref", incomingRefFor("t1"), "HEAD");
      await git(root, "switch", "main");
      await git(root, "branch", "-D", "work");

      expect(await hasIncomingResult(root, "t1")).toBe(true);
      expect(await hasIncomingResult(root, "t2")).toBe(false);
      expect(await incomingDiff(root, "t1", base)).toContain("+2");
      await branchFromIncoming(root, "t1", "keitra/t1-change");
      expect(await git(root, "show", "keitra/t1-change:a.txt")).toBe("2");
      expect(await git(root, "branch", "--show-current")).toBe("main");
      await expect(branchFromIncoming(root, "t1", "bad..name")).rejects.toThrow();
      expect(() => incomingRefFor("../x")).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
