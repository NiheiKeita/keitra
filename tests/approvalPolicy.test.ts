import { describe, expect, it } from "vitest";
import {
  decideApproval,
  pickAllowOption,
  pickRejectOption,
  DEFAULT_AUTO_APPROVE_PATTERNS,
} from "../src/core/approvals/approvalPolicy.js";
import type { PermissionRequest } from "../src/core/agent/agentAdapter.js";

const OPTIONS = [
  { kind: "allow_always", name: "Always Allow", optionId: "allow_always" },
  { kind: "allow_once", name: "Allow", optionId: "allow" },
  { kind: "reject_once", name: "Reject", optionId: "reject" },
];

function requestFor(command: string): PermissionRequest {
  return {
    options: OPTIONS,
    toolCall: { toolCallId: "t1", rawInput: { command }, title: `\`${command}\`` },
  };
}

describe("decideApproval", () => {
  it("auto-approves known read-only commands", () => {
    expect(decideApproval(requestFor("git status"))).toBe("auto_approve");
    expect(decideApproval(requestFor("cat README.md"))).toBe("auto_approve");
  });

  it("requires approval for anything not in the allowlist", () => {
    expect(decideApproval(requestFor("rm -rf ."))).toBe("needs_approval");
    expect(decideApproval(requestFor("curl http://example.com"))).toBe("needs_approval");
  });

  it("requires approval when there is no command to inspect (e.g. non-Bash tools)", () => {
    expect(decideApproval({ options: OPTIONS })).toBe("needs_approval");
  });

  it("respects custom patterns", () => {
    expect(decideApproval(requestFor("npm test"), ["^npm test$"])).toBe("auto_approve");
    expect(decideApproval(requestFor("git status"), ["^npm test$"])).toBe("needs_approval");
  });

  it("has a sane default allowlist", () => {
    expect(DEFAULT_AUTO_APPROVE_PATTERNS.length).toBeGreaterThan(0);
  });
});

describe("pickAllowOption / pickRejectOption", () => {
  it("prefers allow_once for allow, reject_once for reject", () => {
    const req = requestFor("git status");
    expect(pickAllowOption(req)).toEqual({ optionId: "allow" });
    expect(pickRejectOption(req)).toEqual({ optionId: "reject" });
  });

  it("falls back to first/last option when the preferred kind is absent", () => {
    const req: PermissionRequest = { options: [{ optionId: "only-option" }] };
    expect(pickAllowOption(req)).toEqual({ optionId: "only-option" });
    expect(pickRejectOption(req)).toEqual({ optionId: "only-option" });
  });

  it("returns null when there are no options at all", () => {
    const req: PermissionRequest = { options: [] };
    expect(pickAllowOption(req)).toBeNull();
    expect(pickRejectOption(req)).toBeNull();
  });
});

describe("decideApproval in a worker container", () => {
  const options = [{ kind: "allow_once", optionId: "allow" }];

  it("auto-approves edits and arbitrary commands inside the container", () => {
    expect(
      decideApproval(
        { options, toolCall: { toolCallId: "1", rawInput: { command: "npm test" } } },
        undefined,
        { runtime: "container" },
      ),
    ).toBe("auto_approve");
    expect(
      decideApproval({ options, toolCall: { toolCallId: "2", title: "Edit src/a.ts" } }, undefined, {
        runtime: "container",
      }),
    ).toBe("auto_approve");
  });

  it("still asks for MCP tool calls, which can reach outside the container", () => {
    expect(
      decideApproval({ options, toolCall: { toolCallId: "3", title: "mcp__github__create_issue" } }, undefined, {
        runtime: "container",
      }),
    ).toBe("needs_approval");
  });

  it("keeps the host policy unchanged", () => {
    expect(
      decideApproval({ options, toolCall: { toolCallId: "4", rawInput: { command: "npm test" } } }),
    ).toBe("needs_approval");
  });
});
