const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { buildAndImportService } = require("../build-import-image.js");

describe("build-import-image ordering", () => {
  it("runs crictl rmi --prune strictly BEFORE ctr images import and never after", () => {
    const commands = [];
    const res = buildAndImportService("web-ui", {
      shortSha: "abc1234",
      fullSha: "abc1234567890",
      timestamp: "testts",
      run: (cmd) => {
        commands.push(cmd);
      },
    });

    assert.equal(res.imageName, "local-agentic-sandbox-web-ui:v-abc1234-testts");
    const pruneIdx = commands.findIndex((c) => c.includes("crictl rmi --prune"));
    const importIdx = commands.findIndex((c) => c.includes("ctr -n k8s.io images import"));
    const lastPruneIdx = commands.reduce(
      (acc, c, i) => (c.includes("crictl rmi --prune") ? i : acc),
      -1
    );

    assert.ok(pruneIdx >= 0, "expected crictl rmi --prune command");
    assert.ok(importIdx >= 0, "expected ctr images import command");
    assert.ok(
      pruneIdx < importIdx,
      `crictl rmi --prune (index ${pruneIdx}) must run BEFORE ctr images import (index ${importIdx})`
    );
    assert.equal(lastPruneIdx, pruneIdx, "crictl rmi --prune must not run again after import");
  });
});
