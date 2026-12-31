const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("scripts/preflight.mjs defines lint, typecheck, test:gate, and unit-tests steps", () => {
  const preflightPath = path.join(__dirname, "..", "preflight.mjs");
  const src = fs.readFileSync(preflightPath, "utf8");
  assert.match(src, /name:\s*"lint"/);
  assert.match(src, /name:\s*"typecheck"/);
  assert.match(src, /name:\s*"test:gate"/);
  assert.match(src, /name:\s*"unit-tests"/);
  assert.match(src, /tsc",\s*"--noEmit",\s*"-p",\s*"web-ui\/tsconfig\.json"/);
});
