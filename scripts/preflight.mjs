#!/usr/bin/env node
import { spawnSync } from "node:child_process";

const steps = [
  { name: "lint", cmd: "npm", args: ["run", "lint"] },
  { name: "typecheck", cmd: "npx", args: ["tsc", "--noEmit", "-p", "web-ui/tsconfig.json"] },
  { name: "test:gate", cmd: "npm", args: ["run", "test:gate"] },
  { name: "unit-tests", cmd: "npm", args: ["test"] },
];

for (const step of steps) {
  console.log(`\n[preflight] Running ${step.name}: ${step.cmd} ${step.args.join(" ")}`);
  const result = spawnSync(step.cmd, step.args, {
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.status !== 0) {
    console.error(`\n[preflight] FAILED at step "${step.name}" (exit ${result.status ?? 1})`);
    process.exit(result.status ?? 1);
  }
}

console.log("\n[preflight] All checks passed.");
