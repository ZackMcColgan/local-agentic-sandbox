import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cleanupTestWorkspace } from "./isolatedWorkspace.js";
import { registerWorkspaceTools, WORKSPACE_DIR } from "../src/tools/workspaceTools.js";

type RegisteredTool = {
  handler: (
    args: Record<string, unknown>
  ) => Promise<{ content: Array<{ type: string; text: string }> }>;
};

function getRegisteredTools(server: McpServer): Record<string, RegisteredTool> {
  return (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
    ._registeredTools;
}

describe("MCP File Mutation Gateway — L1/L2/L3 Write-Time Gate", () => {
  let mcp: McpServer;

  beforeEach(() => {
    mcp = new McpServer({
      name: "test-mcp-write-gate",
      version: "2.0.0",
    });
    registerWorkspaceTools(mcp);
  });

  after(() => {
    cleanupTestWorkspace();
  });

  it("rejects patch envelope and markdown code fence in workspace_write_file with 0 bytes written", async () => {
    const writeHandler = getRegisteredTools(mcp)["workspace_write_file"].handler;
    const envelopeRes = await writeHandler({
      path: "src/host/jobs.ts",
      content: JSON.stringify({
        patches: [{ search: "child_process';", replace: "child_process';\nexport const x = 1;" }],
      }),
    });
    const envelopeData = JSON.parse(envelopeRes.content[0].text);
    assert.equal(envelopeData.status, "EXECUTION_ERROR");
    assert.match(envelopeData.error, /Write gate L1 rejected/);
    assert.equal(fs.existsSync(path.join(WORKSPACE_DIR, "src/host/jobs.ts")), false);

    const fenceRes = await writeHandler({
      path: "src/host/fenced.ts",
      content: "```ts\nexport const x = 1;\n```",
    });
    const fenceData = JSON.parse(fenceRes.content[0].text);
    assert.equal(fenceData.status, "EXECUTION_ERROR");
    assert.match(fenceData.error, /markdown code fence/i);
    assert.equal(fs.existsSync(path.join(WORKSPACE_DIR, "src/host/fenced.ts")), false);
  });

  it("rejects missed anchor and invalid post-patch TS syntax in workspace_patch_file without mutating disk", async () => {
    const writeHandler = getRegisteredTools(mcp)["workspace_write_file"].handler;
    const patchHandler = getRegisteredTools(mcp)["workspace_patch_file"].handler;

    const initial = "export const count: number = 1;\n";
    const initRes = await writeHandler({ path: "src/counter.ts", content: initial });
    assert.equal(JSON.parse(initRes.content[0].text).status, "SUCCESS");

    const missedRes = await patchHandler({
      path: "src/counter.ts",
      patches: [{ search: "does_not_exist", replace: "export const count = 2;" }],
    });
    const missedData = JSON.parse(missedRes.content[0].text);
    assert.equal(missedData.status, "EXECUTION_ERROR");
    assert.match(missedData.error, /Target text not found/);
    assert.equal(fs.readFileSync(path.join(WORKSPACE_DIR, "src/counter.ts"), "utf8"), initial);

    const brokenRes = await patchHandler({
      path: "src/counter.ts",
      patches: [{ search: "export const count: number = 1;", replace: "export const = ;" }],
    });
    const brokenData = JSON.parse(brokenRes.content[0].text);
    assert.equal(brokenData.status, "EXECUTION_ERROR");
    assert.match(brokenData.error, /Syntax error in src\/counter\.ts/);
    assert.equal(fs.readFileSync(path.join(WORKSPACE_DIR, "src/counter.ts"), "utf8"), initial);
  });
});
