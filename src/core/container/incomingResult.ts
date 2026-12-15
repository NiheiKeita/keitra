import { hostGit, HostGitError } from "../git/hostGit.js";

/** Where a container task's verified commits live on the host. */
export function incomingRefFor(taskId: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(taskId)) throw new Error(`invalid task id: ${taskId}`);
  return `refs/keitra/incoming/${taskId}`;
}

export async function hasIncomingResult(repoPath: string, taskId: string): Promise<boolean> {
  try {
    await hostGit(repoPath, ["rev-parse", "--verify", "--quiet", `${incomingRefFor(taskId)}^{commit}`]);
    return true;
  } catch (err) {
    if (err instanceof HostGitError) return false;
    throw err;
  }
}

/** The verified change as a diff against the commit the task started from. */
export async function incomingDiff(
  repoPath: string,
  taskId: string,
  baseCommit: string,
  opts: { stat?: boolean } = {},
): Promise<string> {
  const args = ["diff", "--no-color", "--no-ext-diff"];
  if (opts.stat) args.push("--stat");
  args.push(`${baseCommit}..${incomingRefFor(taskId)}`);
  return hostGit(repoPath, args);
}

/**
 * Makes a local branch from the verified result. Never touches the
 * working tree or the current branch, so it is safe to run any time.
 */
export async function branchFromIncoming(
  repoPath: string,
  taskId: string,
  branchName: string,
  opts: { force?: boolean } = {},
): Promise<string> {
  await hostGit(repoPath, ["check-ref-format", "--branch", branchName]);
  const args = ["branch"];
  if (opts.force) args.push("--force");
  args.push(branchName, incomingRefFor(taskId));
  await hostGit(repoPath, args);
  return branchName;
}
