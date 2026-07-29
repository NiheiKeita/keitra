import { describe, expect, it } from "vitest";
import { evaluateCompletion } from "../src/core/completion/completionEvaluator.js";

const base = {
  stopReason: "end_turn",
  testResult: null,
  pendingApprovals: 0,
  forbiddenFilesChanged: [] as string[],
};

describe("evaluateCompletion", () => {
  it("is DONE when the turn ended normally and there is nothing else to flag", () => {
    expect(evaluateCompletion(base)).toEqual({ status: "DONE" });
  });

  it("is WAITING_USER when there are pending approvals, even if the turn looked done", () => {
    expect(evaluateCompletion({ ...base, pendingApprovals: 2 })).toEqual({
      status: "WAITING_USER",
      reason: "2 approval(s) still pending",
    });
  });

  it("never treats a pending approval as completion, regardless of other signals", () => {
    const result = evaluateCompletion({
      ...base,
      pendingApprovals: 1,
      testResult: { passed: false },
      forbiddenFilesChanged: ["secrets.env"],
    });
    expect(result.status).toBe("WAITING_USER");
  });

  it("is FAILED when a forbidden path was changed", () => {
    expect(evaluateCompletion({ ...base, forbiddenFilesChanged: ["secrets.env"] })).toEqual({
      status: "FAILED",
      reason: "changed forbidden path(s): secrets.env",
    });
  });

  it("is FAILED when the turn did not end with stopReason end_turn", () => {
    expect(evaluateCompletion({ ...base, stopReason: "cancelled" })).toEqual({
      status: "FAILED",
      reason: "turn did not end normally (stopReason=cancelled)",
    });
  });

  it("is FAILED when the required test_command failed", () => {
    expect(evaluateCompletion({ ...base, testResult: { passed: false } })).toEqual({
      status: "FAILED",
      reason: "required test_command failed",
    });
  });

  it("is DONE when the required test_command passed", () => {
    expect(evaluateCompletion({ ...base, testResult: { passed: true } })).toEqual({ status: "DONE" });
  });
});
