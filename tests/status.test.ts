import { describe, expect, it } from "vitest";
import { canTransition, isTerminal } from "../src/core/domain/status.js";

describe("canTransition", () => {
  it("allows the normal happy path", () => {
    expect(canTransition("QUEUED", "ANALYZING")).toBe(true);
    expect(canTransition("ANALYZING", "PREPARING")).toBe(true);
    expect(canTransition("PREPARING", "WORKING")).toBe(true);
    expect(canTransition("WORKING", "TESTING")).toBe(true);
    expect(canTransition("TESTING", "REVIEWING")).toBe(true);
    expect(canTransition("REVIEWING", "DONE")).toBe(true);
  });

  it("rejects skipping states", () => {
    expect(canTransition("QUEUED", "WORKING")).toBe(false);
    expect(canTransition("QUEUED", "DONE")).toBe(false);
  });

  it("rejects transitions out of terminal states", () => {
    expect(canTransition("DONE", "WORKING")).toBe(false);
    expect(canTransition("CANCELLED", "QUEUED")).toBe(false);
  });

  it("allows retrying a failed task from QUEUED", () => {
    expect(canTransition("FAILED", "QUEUED")).toBe(true);
  });

  it("identifies terminal states", () => {
    expect(isTerminal("DONE")).toBe(true);
    expect(isTerminal("CANCELLED")).toBe(true);
    expect(isTerminal("FAILED")).toBe(false);
    expect(isTerminal("WORKING")).toBe(false);
  });
});
