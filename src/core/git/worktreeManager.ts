import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, realpathSync } from "node:fs";
import { dirname, basename, join } from "node:path";

const execFileAsync = promisify(execFile);

/**
 * Resolves symlinks in `path` so it can be compared against what `git`
 * reports (git always resolves the real path). The path itself may not
 * exist yet (e.g. a worktree about to be created), so we resolve as much of
 * the path as already exists and leave the rest untouched.
 */
function toComparablePath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  if (existsSync(parent)) return join(realpathSync(parent), basename(path));
  return path;
}

export interface GitStatusEntry {
  /** Two-letter porcelain status code, e.g. "M ", "??", "A ". */
  status: string;
  path: string;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  head: string;
}

export class WorktreeError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "WorktreeError";
  }
}

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

export function branchNameFor(branchPrefix: string, taskId: string, title: string): string {
  const slug = slugify(title) || "task";
  return `${branchPrefix}/task-${taskId}-${slug}`;
}

export function worktreePathFor(worktreeRoot: string, repoName: string, taskId: string): string {
  return `${worktreeRoot}/${repoName}/TASK-${taskId}`;
}

async function git(repoPath: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd: repoPath });
    return stdout;
  } catch (err) {
    throw new WorktreeError(`git ${args.join(" ")} failed in ${repoPath}: ${(err as Error).message}`, err);
  }
}

export class WorktreeManager {
  /** Creates a new branch and worktree. Reuses an existing worktree at `worktreePath` if one is already registered for it. */
  async createWorktree(opts: {
    repoPath: string;
    worktreePath: string;
    branchName: string;
    baseBranch: string;
  }): Promise<void> {
    const existing = await this.listWorktrees(opts.repoPath);
    const target = toComparablePath(opts.worktreePath);
    if (existing.some((w) => w.path === target)) {
      return;
    }
    await git(opts.repoPath, [
      "worktree",
      "add",
      "-b",
      opts.branchName,
      opts.worktreePath,
      opts.baseBranch,
    ]);
  }

  async removeWorktree(repoPath: string, worktreePath: string, opts: { force?: boolean } = {}): Promise<void> {
    const args = ["worktree", "remove", worktreePath];
    if (opts.force) args.push("--force");
    await git(repoPath, args);
  }

  async listWorktrees(repoPath: string): Promise<WorktreeInfo[]> {
    const output = await git(repoPath, ["worktree", "list", "--porcelain"]);
    const worktrees: WorktreeInfo[] = [];
    let current: Partial<WorktreeInfo> = {};
    for (const line of output.split("\n")) {
      if (line.startsWith("worktree ")) {
        if (current.path) worktrees.push(current as WorktreeInfo);
        current = { path: line.slice("worktree ".length), branch: null, head: "" };
      } else if (line.startsWith("HEAD ")) {
        current.head = line.slice("HEAD ".length);
      } else if (line.startsWith("branch ")) {
        current.branch = line.slice("branch ".length).replace("refs/heads/", "");
      } else if (line === "" && current.path) {
        worktrees.push(current as WorktreeInfo);
        current = {};
      }
    }
    if (current.path) worktrees.push(current as WorktreeInfo);
    return worktrees;
  }

  async status(worktreePath: string): Promise<GitStatusEntry[]> {
    const output = await git(worktreePath, ["status", "--porcelain"]);
    return output
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => ({ status: line.slice(0, 2), path: line.slice(3) }));
  }

  async diff(worktreePath: string, opts: { staged?: boolean } = {}): Promise<string> {
    const args = ["diff"];
    if (opts.staged) args.push("--staged");
    return git(worktreePath, args);
  }

  async changedFiles(worktreePath: string): Promise<string[]> {
    const entries = await this.status(worktreePath);
    return entries.map((e) => e.path);
  }
}

export interface FileConflict {
  path: string;
  taskIds: string[];
}

/**
 * Simple conflict detector: flags any file touched by more than one of the
 * given tasks' changed-file sets.
 */
export function detectFileConflicts(changedFilesByTaskId: Record<string, string[]>): FileConflict[] {
  const owners = new Map<string, string[]>();
  for (const [taskId, files] of Object.entries(changedFilesByTaskId)) {
    for (const file of files) {
      const list = owners.get(file) ?? [];
      list.push(taskId);
      owners.set(file, list);
    }
  }
  const conflicts: FileConflict[] = [];
  for (const [path, taskIds] of owners) {
    if (taskIds.length > 1) conflicts.push({ path, taskIds });
  }
  return conflicts;
}
