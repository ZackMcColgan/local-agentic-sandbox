import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { step1 } from "../src/step1";
import { step2 } from "../src/step2";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("pipeline steps", () => {
  it("exports step numbers", () => {
    expect(step1).toBe(1);
    expect(step2).toBe(2);
  });
});

describe("game artifacts", () => {
  it("surfing-game.html is present and non-empty", () => {
    expect(readFileSync(resolve(root, "surfing-game.html"), "utf8").length).toBeGreaterThan(0);
  });
  it("zoes-watermelon-catch.html is present and non-empty", () => {
    expect(readFileSync(resolve(root, "zoes-watermelon-catch.html"), "utf8").length).toBeGreaterThan(0);
  });
  it("scheduler heartbeat file exists", () => {
    expect(existsSync(resolve(root, ".scheduler-daemon-heartbeat"))).toBe(true);
  });
});