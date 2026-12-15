import type { AgentKind } from "../domain/task.js";
import { buildExecArgs, CONTAINER_WORKSPACE } from "./containerRuntime.js";

/** The agent bridge command as installed in the worker image (see docker/worker/Dockerfile). */
const AGENT_COMMANDS: Record<AgentKind, string[]> = {
  "claude-code": ["claude-code-acp"],
  codex: ["codex", "app-server", "--stdio"],
};

/**
 * Command + args that start the agent bridge inside a worker container.
 * `docker exec -i` connects stdin/stdout straight through, so the ACP
 * (or Codex app-server) JSON-RPC stream works unchanged and permission
 * requests still reach Keitra's ApprovalService on the host.
 */
export function agentCommandInContainer(
  agent: AgentKind,
  containerName: string,
  forwardEnv: string[],
): { command: string; args: string[] } {
  return {
    command: "docker",
    args: buildExecArgs(containerName, AGENT_COMMANDS[agent], {
      interactive: true,
      workdir: CONTAINER_WORKSPACE,
      forwardEnv,
    }),
  };
}
