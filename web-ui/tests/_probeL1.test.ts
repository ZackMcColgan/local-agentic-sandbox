import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gatewayWriteLandThenRepair } from "../lib/subagents/fileMutationGateway";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "probe-"));
const cases: Array<[string, string]> = [
  ["a.ts", "```ts\nconst x = 1;\n```\n"],
  ["b.txt", "<tool_call>\n{\"path\":\"x\"}\n</tool_call>\n"],
  ["c.txt", "=== FILE: x.ts ===\n"],
  ["d.ts", "const a: number = \n"],
];
for (const [name, body] of cases) {
  const res = gatewayWriteLandThenRepair(tmp, name, body);
  console.log(name, JSON.stringify({ landed: res.landed, layer: res.layer, code: res.code, bytes: res.bytesWritten, diag: (res.diagnostics || "").split("\n")[0] }));
}
const dir = path.join(tmp, "sub");
const nested = gatewayWriteLandThenRepair(tmp, "sub/e.ts", "export const y = 2;\n");
console.log("nested", JSON.stringify(nested), fs.existsSync(path.join(dir, "e.ts")));