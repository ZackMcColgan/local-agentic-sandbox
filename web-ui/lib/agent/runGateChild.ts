/**
 * Child-process entrypoint for running the test gate in an isolated process.
 *
 * Usage: node runGateChild.js '<json-args>'
 * where <json-args> is a JSON object: { repoRoot: string, changedFiles: string[] }
 *
 * Runs runTestGate (same import path and call signature as verifier.ts) and
 * prints the JSON-serialized outcome to stdout, then exits 0.
 */
import fs from "node:fs";
import { runTestGate } from "../testGate";

interface RunGateChildArgs {
  repoRoot: string;
  changedFiles: string[];
}

function main(): void {
  const rawArgs = process.argv[2];
  if (!rawArgs) {
    throw new Error("runGateChild requires a JSON args argument in process.argv[2]");
  }

  const parsed: unknown = JSON.parse(rawArgs);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as RunGateChildArgs).repoRoot !== "string" ||
    !Array.isArray((parsed as RunGateChildArgs).changedFiles)
  ) {
    throw new Error(
      "runGateChild args must be an object with repoRoot: string and changedFiles: string[]"
    );
  }

  const { repoRoot, changedFiles } = parsed as RunGateChildArgs;

  // Matches verifier.ts: runTestGate({ repoRoot, changedFiles }) -> outcome.
  const outcome = runTestGate({
    repoRoot,
    changedFiles,
  });

  // Synchronous write on its own line: the parent parses the last stdout
  // line, and an async pipe write could be truncated by the exit below.
  fs.writeSync(1, `\n${JSON.stringify(outcome)}\n`);
}

try {
  main();
} catch (error) {
  fs.writeSync(2, error instanceof Error ? error.message : String(error));
  process.exit(1);
} finally {
  // The task contract requires a zero exit code after printing the result.
  if (!process.exitCode) process.exit(0);
}
