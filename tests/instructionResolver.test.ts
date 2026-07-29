import { describe, expect, it } from "vitest";
import { resolveInstructions } from "../src/core/tasks/instructionResolver.js";

describe("resolveInstructions", () => {
  it("passes through a single instruction unchanged", () => {
    const [result] = resolveInstructions([
      { target: "scope", source: "task_description", content: "fix the bug" },
    ]);
    expect(result!.applied.content).toBe("fix the bug");
    expect(result!.discarded).toHaveLength(0);
  });

  it("prefers user_direct over everything else", () => {
    const [result] = resolveInstructions([
      { target: "scope", source: "secretary", content: "guess A" },
      { target: "scope", source: "repository_default", content: "guess B" },
      { target: "scope", source: "task_description", content: "guess C" },
      { target: "scope", source: "user_direct", content: "do X" },
    ]);
    expect(result!.applied.content).toBe("do X");
    expect(result!.discarded).toHaveLength(3);
  });

  it("resolves independently per target", () => {
    const resolved = resolveInstructions([
      { target: "scope", source: "task_description", content: "fix bug" },
      { target: "test-command", source: "repository_default", content: "npm test" },
      { target: "test-command", source: "user_direct", content: "npm run test:unit" },
    ]);
    const byTarget = Object.fromEntries(resolved.map((r) => [r.target, r.applied.content]));
    expect(byTarget["scope"]).toBe("fix bug");
    expect(byTarget["test-command"]).toBe("npm run test:unit");
  });

  it("breaks ties between same-source instructions by preferring the later one", () => {
    const [result] = resolveInstructions([
      { target: "scope", source: "user_direct", content: "first" },
      { target: "scope", source: "user_direct", content: "second, updated" },
    ]);
    expect(result!.applied.content).toBe("second, updated");
  });
});
