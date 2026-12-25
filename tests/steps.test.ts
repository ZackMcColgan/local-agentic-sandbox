import { describe, it, expect } from "vitest";
import { step1 } from "../src/step1";
import { step2 } from "../src/step2";

describe("pipeline steps", () => {
  it("step1 exports 1", () => expect(step1).toBe(1));
  it("step2 exports 2", () => expect(step2).toBe(2));
});