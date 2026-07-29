/**
 * Commands that are always blocked, regardless of the user's approval —
 * distinct from approvalPolicy's auto-approve allowlist, which only decides
 * whether to *ask*. These patterns are for the small set of operations that
 * should never run even if a human clicks "allow", because the blast radius
 * is bigger than "this one task's worktree" (wiping the filesystem,
 * exfiltrating credentials to an attacker-controlled host, etc).
 */
export const DEFAULT_COMMAND_DENYLIST: readonly string[] = [
  "rm\\s+(-[a-z]*f[a-z]*r|-[a-z]*r[a-z]*f)\\s+/(\\s|$)", // rm -rf / (and -fr variants)
  "^\\s*:\\(\\)\\s*\\{.*:\\|:.*\\};?:", // classic fork bomb
  "mkfs\\.", // reformats a filesystem
  "dd\\s+.*of=/dev/(disk|sd|nvme|hd)", // raw disk overwrite
  ">\\s*/dev/(sd|nvme|hd|disk)", // redirect into a raw block device
  "curl[^|]*\\|\\s*(sudo\\s+)?(bash|sh|zsh)\\b", // curl | sh style remote code execution
  "wget[^|]*\\|\\s*(sudo\\s+)?(bash|sh|zsh)\\b",
];

export interface DenylistMatch {
  blocked: boolean;
  reason?: string;
}

/** Checks `command` against the denylist. Matching is intentionally case-sensitive-off and substring-based. */
export function checkCommandDenylist(
  command: string,
  patterns: readonly string[] = DEFAULT_COMMAND_DENYLIST,
): DenylistMatch {
  for (const pattern of patterns) {
    if (new RegExp(pattern, "i").test(command)) {
      return { blocked: true, reason: `matches denylisted pattern: ${pattern}` };
    }
  }
  return { blocked: false };
}
