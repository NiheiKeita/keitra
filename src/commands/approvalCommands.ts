import type { Command } from "commander";
import { KeitraCore } from "../core/keitraCore.js";

function describeOutbound(action: { id: number; taskId: string; kind: string; status: string; payloadJson: string }): string {
  const payload = JSON.parse(action.payloadJson) as { remote?: string; branch?: string; base?: string; draft?: boolean };
  return `${action.id}  [${action.status}]  ${action.kind}  ${payload.remote}/${payload.branch} -> ${payload.base}${payload.draft ? " (draft)" : ""}  task ${action.taskId}`;
}

/** Agent permission approvals and proposed pushes/PRs (outbound actions). */
export function registerApprovalCommands(program: Command): void {
  program
    .command("approval:list")
    .description("List pending approvals for a task")
    .argument("<taskId>", "task id")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action((taskId: string, opts: { dataDir?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      const pending = core.approvals.listPending(taskId);
      if (pending.length === 0) {
        console.log("No pending approvals.");
      }
      for (const approval of pending) {
        const title =
          (approval.request as { toolCall?: { title?: string } }).toolCall?.title ?? "(unknown)";
        console.log(`${approval.id}  ${title}  (requested ${approval.createdAt})`);
      }
      core.close();
    });

  program
    .command("approval:grant")
    .description("Grant a pending approval, letting the blocked agent proceed")
    .argument("<approvalId>", "approval id (from approval:list)")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action((approvalId: string, opts: { dataDir?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      const approval = core.approvals.decide(Number(approvalId), "granted");
      console.log(`Approval ${approval.id} granted.`);
      core.close();
    });

  program
    .command("approval:deny")
    .description("Deny a pending approval; the agent will be told its request was rejected")
    .argument("<approvalId>", "approval id (from approval:list)")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action((approvalId: string, opts: { dataDir?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      const approval = core.approvals.decide(Number(approvalId), "denied");
      console.log(`Approval ${approval.id} denied.`);
      core.close();
    });

  program
    .command("outbound:list")
    .description("List pushes/PRs Keitra proposed (waiting ones by default)")
    .argument("[taskId]", "only this task (shows every status)")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action((taskId: string | undefined, opts: { dataDir?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      const actions = taskId ? core.outbound.listByTask(taskId) : core.outbound.listPending();
      if (actions.length === 0) console.log(taskId ? "No outbound actions for this task." : "Nothing waits for approval.");
      for (const action of actions) console.log(describeOutbound(action));
      core.close();
    });

  program
    .command("outbound:show")
    .description("Show exactly what an outbound action would push and post")
    .argument("<id>", "action id (from outbound:list)")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action((id: string, opts: { dataDir?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      const action = core.outbound.get(Number(id));
      const payload = JSON.parse(action.payloadJson) as Record<string, unknown>;
      console.log(describeOutbound(action));
      console.log(`commit:  ${String(payload.headCommit)}`);
      console.log(`title:   ${String(payload.title)}`);
      console.log("");
      console.log(String(payload.body));
      if (action.result) console.log(`\nresult:  ${JSON.stringify(action.result)}`);
      core.close();
    });

  program
    .command("outbound:approve")
    .description("Approve a proposed push/PR and run it now (also re-runs one that needed setup)")
    .argument("<id>", "action id (from outbound:list)")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action(async (id: string, opts: { dataDir?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      try {
        const actionId = Number(id);
        if (core.outbound.get(actionId).status === "proposed") core.outbound.approve(actionId, "user");
        const result = await core.outbound.execute(actionId);
        if (result.status === "executed") console.log(`Pull request created: ${result.url}`);
        else {
          console.error(result.status === "needs_setup" ? `Needs setup: ${result.message}` : `Failed: ${result.message}`);
          process.exitCode = 1;
        }
      } finally {
        core.close();
      }
    });

  program
    .command("outbound:deny")
    .description("Decline a proposed push/PR; the verified result stays local (task:diff / task:checkout)")
    .argument("<id>", "action id (from outbound:list)")
    .option("-r, --reason <text>", "why")
    .option("--data-dir <path>", "override the data directory (default: ~/.keitra)")
    .action((id: string, opts: { dataDir?: string; reason?: string }) => {
      const core = KeitraCore.open(opts.dataDir);
      const action = core.outbound.deny(Number(id), "user", opts.reason);
      console.log(`Outbound action ${action.id} declined.`);
      core.close();
    });
}
