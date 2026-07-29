import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  WorktreeManager,
  branchNameFor,
  worktreePathFor,
  detectFileConflicts,
} from "../src/core/git/worktreeManager.js";

const execFileAsync = promisify(execFile);

describe("branchNameFor / worktreePathFor", () => {
  it("builds a slugified branch name", () => {
    expect(branchNameFor("keitra", "abc123", "Fix Login Bug!!")).toBe(
      "keitra/task-abc123-fix-login-bug",
    );
  });

  it("builds the worktree path convention", () => {
    expect(worktreePathFor("/root", "myrepo", "abc123")).toBe("/root/myrepo/TASK-abc123");
  });
});

describe("detectFileConflicts", () => {
  it("finds files touched by more than one task", () => {
    const conflicts = detectFileConflicts({
      "task-1": ["src/a.ts", "src/b.ts"],
      "task-2": ["src/b.ts", "src/c.ts"],
      "task-3": ["src/d.ts"],
    });
    expect(conflicts).toEqual([{ path: "src/b.ts", taskIds: ["task-1", "task-2"] }]);
  });

  it("returns nothing when there is no overlap", () => {
    expect(detectFileConflicts({ "task-1": ["a.ts"], "task-2": ["b.ts"] })).toEqual([]);
  });
});

describe("WorktreeManager (against a real temp git repo)", () => {
  let repoPath: string;
  let worktreeRoot: string;
  const manager = new WorktreeManager();

  beforeEach(async () => {
    repoPath = mkdtempSync(join(tmpdir(), "keitra-repo-"));
    worktreeRoot = mkdtempSync(join(tmpdir(), "keitra-worktrees-"));
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repoPath });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoPath });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: repoPath });
    writeFileSync(join(repoPath, "README.md"), "hello\n");
    await execFileAsync("git", ["add", "."], { cwd: repoPath });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoPath });
  });

  afterEach(() => {
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(worktreeRoot, { recursive: true, force: true });
  });

  it("creates a worktree with a new branch, then removes it", async () => {
    const wtPath = join(worktreeRoot, "TASK-1");
    await manager.createWorktree({
      repoPath,
      worktreePath: wtPath,
      branchName: "keitra/task-1-demo",
      baseBranch: "main",
    });

    const resolvedWtPath = realpathSync(wtPath);
    const worktrees = await manager.listWorktrees(repoPath);
    expect(
      worktrees.some((w) => w.path === resolvedWtPath && w.branch === "keitra/task-1-demo"),
    ).toBe(true);

    await manager.removeWorktree(repoPath, wtPath);
    const afterRemoval = await manager.listWorktrees(repoPath);
    expect(afterRemoval.some((w) => w.path === resolvedWtPath)).toBe(false);
  });

  it("is idempotent when the worktree already exists", async () => {
    const wtPath = join(worktreeRoot, "TASK-2");
    await manager.createWorktree({
      repoPath,
      worktreePath: wtPath,
      branchName: "keitra/task-2-demo",
      baseBranch: "main",
    });
    // Second call must not throw even though the worktree/branch already exist.
    await expect(
      manager.createWorktree({
        repoPath,
        worktreePath: wtPath,
        branchName: "keitra/task-2-demo",
        baseBranch: "main",
      }),
    ).resolves.not.toThrow();
  });

  it("reports changed files via status()", async () => {
    const wtPath = join(worktreeRoot, "TASK-3");
    await manager.createWorktree({
      repoPath,
      worktreePath: wtPath,
      branchName: "keitra/task-3-demo",
      baseBranch: "main",
    });
    writeFileSync(join(wtPath, "new-file.txt"), "content\n");
    const status = await manager.status(wtPath);
    expect(status).toEqual([{ status: "??", path: "new-file.txt" }]);
    expect(await manager.changedFiles(wtPath)).toEqual(["new-file.txt"]);
  });

  it("produces a diff for staged changes", async () => {
    const wtPath = join(worktreeRoot, "TASK-4");
    await manager.createWorktree({
      repoPath,
      worktreePath: wtPath,
      branchName: "keitra/task-4-demo",
      baseBranch: "main",
    });
    writeFileSync(join(wtPath, "README.md"), "hello\nworld\n");
    await execFileAsync("git", ["add", "."], { cwd: wtPath });
    const diff = await manager.diff(wtPath, { staged: true });
    expect(diff).toContain("+world");
  });
});
