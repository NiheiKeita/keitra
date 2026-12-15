import { ContainerPolicyError } from "./containerRuntime.js";

/**
 * Model-auth env vars that may be forwarded into a worker container by
 * default. Only the agent's own login is allowed in; nothing that can reach
 * GitHub or other services.
 */
export const DEFAULT_AUTH_ENV = ["CLAUDE_CODE_OAUTH_TOKEN"] as const;

/** Never forwarded into a container, whatever the config says. */
const NEVER_FORWARD: RegExp[] = [
  /^GH_/,
  /^GITHUB_/,
  /^GIT_/,
  /^SSH_/,
  /^AWS_/,
  /^GOOGLE_/,
  /^AZURE_/,
  /^NPM_TOKEN$/,
  /^DOCKER_/,
  /^HOME$/,
  /^PATH$/,
];

export function assertForwardable(name: string): void {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) {
    throw new ContainerPolicyError(`invalid env name: ${name}`);
  }
  if (NEVER_FORWARD.some((pattern) => pattern.test(name))) {
    throw new ContainerPolicyError(`${name} must never be forwarded into a worker container`);
  }
}

/**
 * Returns the auth env var names to forward with `docker exec -e NAME`.
 * Only names that are allowed AND actually set on the host are returned, so
 * the container never sees an empty variable it might misread.
 */
export function selectAuthEnv(
  allowed: readonly string[],
  hostEnv: NodeJS.ProcessEnv = process.env,
): string[] {
  const selected: string[] = [];
  for (const name of allowed) {
    assertForwardable(name);
    if (hostEnv[name]) selected.push(name);
  }
  return selected;
}
