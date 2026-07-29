import { resolve, sep } from "node:path";

export class PathEscapeError extends Error {
  constructor(childPath: string, rootPath: string) {
    super(`Refusing to use path outside of its root: ${childPath} is not under ${rootPath}`);
    this.name = "PathEscapeError";
  }
}

/**
 * Throws if `childPath` would resolve outside of `rootPath`. Used to keep
 * worktree paths confined to the configured `worktree_root` even if a task
 * title/slug were crafted to contain `../` segments (defense in depth —
 * `branchNameFor`/`worktreePathFor` already slugify titles, but this is the
 * hard boundary).
 */
export function ensureWithinRoot(childPath: string, rootPath: string): void {
  const resolvedRoot = resolve(rootPath);
  const resolvedChild = resolve(childPath);
  if (resolvedChild !== resolvedRoot && !resolvedChild.startsWith(resolvedRoot + sep)) {
    throw new PathEscapeError(resolvedChild, resolvedRoot);
  }
}
