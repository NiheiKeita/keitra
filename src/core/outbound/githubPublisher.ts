import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Runs a host command with an argument array (never through a shell). */
export type CommandRunner = (command: string, args: string[], cwd: string) => Promise<RunResult>;

export const runCommand: CommandRunner = (command, args, cwd) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" }, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : error ? 1 : 0;
        resolve({ stdout: String(stdout), stderr: String(stderr || (error && !stderr ? error.message : "")), exitCode: code });
      },
    );
  });

/** Something only the user can fix (sign in to gh, set up the remote). The action can be retried after. */
export class PublisherSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublisherSetupError";
  }
}

export class PublisherPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublisherPolicyError";
  }
}

export class PublisherError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublisherError";
  }
}

export interface PushRequest {
  remote: string;
  /** Local ref holding the verified commits, e.g. refs/keitra/incoming/<task>. */
  sourceRef: string;
  /** The remote branch to create or fast-forward. */
  branch: string;
}

export interface PullRequestRequest {
  base: string;
  head: string;
  title: string;
  body: string;
  draft: boolean;
}

const AUTH_HINT = /gh auth login|not logged in|authentication|could not read Username|Permission denied \(publickey\)|403/i;

/**
 * The only code in Keitra that talks to GitHub. Runs on the host with the
 * user's own git and gh credentials, which never enter a container. It
 * refuses anything but a normal push of a keitra/ branch: no force push,
 * and never the base branch, main or master.
 */
export class GitHubPublisher {
  constructor(
    private readonly repoPath: string,
    private readonly policy: { branchPrefix: string; protectedBranches: string[] },
    private readonly run: CommandRunner = runCommand,
  ) {}

  assertPushAllowed(req: PushRequest): void {
    const { branch } = req;
    if (!branch.startsWith(`${this.policy.branchPrefix}/`)) {
      throw new PublisherPolicyError(`only ${this.policy.branchPrefix}/ branches can be pushed, not "${branch}"`);
    }
    const protectedNames = new Set(["main", "master", ...this.policy.protectedBranches]);
    if (protectedNames.has(branch)) {
      throw new PublisherPolicyError(`refusing to push to protected branch "${branch}"`);
    }
    if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes("..") || branch.startsWith("-")) {
      throw new PublisherPolicyError(`invalid branch name "${branch}"`);
    }
    if (!/^refs\/keitra\/incoming\/[A-Za-z0-9._-]+$/.test(req.sourceRef)) {
      throw new PublisherPolicyError(`can only push verified results (refs/keitra/incoming/*), not "${req.sourceRef}"`);
    }
    if (!/^[A-Za-z0-9._-]+$/.test(req.remote) || req.remote.startsWith("-")) {
      throw new PublisherPolicyError(`invalid remote "${req.remote}"`);
    }
  }

  async resolveRef(ref: string): Promise<string> {
    const result = await this.run("git", ["rev-parse", "--verify", `${ref}^{commit}`], this.repoPath);
    if (result.exitCode !== 0) throw new PublisherError(`cannot resolve ${ref}: ${result.stderr.trim()}`);
    return result.stdout.trim();
  }

  async push(req: PushRequest): Promise<void> {
    this.assertPushAllowed(req);
    // No --force and no "+" in the refspec: git itself refuses a non-fast-forward.
    const result = await this.run(
      "git",
      ["push", "--no-verify", "--", req.remote, `${req.sourceRef}:refs/heads/${req.branch}`],
      this.repoPath,
    );
    if (result.exitCode !== 0) {
      const message = `git push failed: ${result.stderr.trim()}`;
      throw AUTH_HINT.test(result.stderr) ? new PublisherSetupError(message) : new PublisherError(message);
    }
  }

  /** Returns the PR URL. */
  async createPullRequest(req: PullRequestRequest): Promise<string> {
    const auth = await this.run("gh", ["auth", "status"], this.repoPath);
    if (auth.exitCode !== 0) {
      throw new PublisherSetupError("GitHub CLI is not signed in. Run `gh auth login`, then approve again.");
    }
    const dir = mkdtempSync(join(tmpdir(), "keitra-pr-"));
    try {
      const bodyFile = join(dir, "body.md");
      writeFileSync(bodyFile, req.body);
      const args = ["pr", "create", "--base", req.base, "--head", req.head, "--title", req.title, "--body-file", bodyFile];
      if (req.draft) args.push("--draft");
      const result = await this.run("gh", args, this.repoPath);
      if (result.exitCode !== 0) {
        const message = `gh pr create failed: ${result.stderr.trim()}`;
        throw AUTH_HINT.test(result.stderr) ? new PublisherSetupError(message) : new PublisherError(message);
      }
      const url = /https:\/\/\S+\/pull\/\d+/.exec(result.stdout)?.[0];
      if (!url) throw new PublisherError(`gh pr create gave no PR URL: ${result.stdout.trim()}`);
      return url;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
