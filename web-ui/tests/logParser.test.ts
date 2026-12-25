import { describe, it, expect } from "vitest";
import { parseLog, countByLevel } from "../lib/logParser";

describe("logParser", () => {
  it("parses lines", () => {
    const lines = parseLog("a\nb\nc");
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => l.msg)).toEqual(["a", "b", "c"]);
  });
  it("counts levels", () => {
    const lines = parseLog("x\ny");
    expect(countByLevel(lines)).toEqual({ info: 2 });
  });
  it("handles empty input", () => {
    expect(parseLog("")).toEqual([]);
    expect(countByLevel([])).toEqual({});
  });
});