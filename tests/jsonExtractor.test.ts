import { describe, expect, it } from "vitest";
import { extractJson } from "../src/core/secretary/jsonExtractor.js";

describe("extractJson", () => {
  it("parses a clean JSON object", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
  });

  it("strips a markdown code fence", () => {
    expect(extractJson('Sure, here you go:\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it("extracts the first balanced object from surrounding prose", () => {
    expect(extractJson('Here is the plan: {"a":1, "b": {"c": 2}} Hope that helps!')).toEqual({
      a: 1,
      b: { c: 2 },
    });
  });

  it("returns null when there is no JSON at all", () => {
    expect(extractJson("I cannot help with that.")).toBeNull();
  });
});
