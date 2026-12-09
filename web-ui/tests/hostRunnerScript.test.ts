import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  getBridgeManifest,
  computeBridgeSourceSha256,
  computeProtocolContractSha256,
  PROTOCOL_VERSION,
} from "../../host-bridge/manifest";

describe("Architecture Deletion & Provenance Conformance Suite", () => {
  const repoRoot = path.resolve(__dirname, "../..");
  const scriptPath = path.join(repoRoot, "scripts/Start-HostRunner.ps1");

  it("Test 1: asserts scripts/Start-HostRunner.ps1 does NOT exist on disk", () => {
    assert.strictEqual(
      fs.existsSync(scriptPath),
      false,
      "scripts/Start-HostRunner.ps1 must not exist on disk; compiled native daemon replaces it"
    );
  });

  it("Test 2: asserts no repo source files in scripts/, deploy/, web-ui/app/, web-ui/lib/ contain Start-HostRunner.ps1", () => {
    const searchDirs = ["scripts", "deploy", "web-ui/app", "web-ui/lib"];
    const violations: string[] = [];

    function scan(dir: string) {
      if (!fs.existsSync(dir)) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scan(fullPath);
        } else if (entry.isFile()) {
          const content = fs.readFileSync(fullPath, "utf8");
          if (content.includes("Start-HostRunner.ps1")) {
            violations.push(path.relative(repoRoot, fullPath).replace(/\\/g, "/"));
          }
        }
      }
    }

    for (const relDir of searchDirs) {
      scan(path.join(repoRoot, relDir));
    }

    assert.deepStrictEqual(
      violations,
      [],
      `Found forbidden references to Start-HostRunner.ps1 in: ${violations.join(", ")}`
    );
  });

  it(
    "Test 3: asserts C:\\AI\\ai-control\\bin\\host-runner.exe exists and is a valid compiled executable (> 50MB)",
    { skip: process.platform !== "win32" ? "Windows-only compiled binary path" : false },
    () => {
      const exePath = "C:\\AI\\ai-control\\bin\\host-runner.exe";
      assert.strictEqual(
        fs.existsSync(exePath),
        true,
        `Compiled executable must exist at ${exePath}`
      );
      const stats = fs.statSync(exePath);
      const sizeInMB = stats.size / (1024 * 1024);
      assert.ok(
        sizeInMB > 50,
        `Compiled binary at ${exePath} must be > 50MB, but got ${sizeInMB.toFixed(2)} MB`
      );
    }
  );

  it("Test 4: asserts host-bridge/manifest.ts and build-host-runner.js share protocolContractSha256 and bridgeSourceSha256 matching manifest.json", () => {
    const hostBridgeDir = path.join(repoRoot, "host-bridge");
    const manifestJsonPath = path.join(hostBridgeDir, "manifest.json");
    const contractJsonPath = path.join(hostBridgeDir, "protocol-contract.json");

    assert.strictEqual(
      fs.existsSync(contractJsonPath),
      true,
      "host-bridge/protocol-contract.json must exist"
    );
    const contractJson = JSON.parse(fs.readFileSync(contractJsonPath, "utf8"));
    assert.strictEqual(
      contractJson.protocolVersion,
      PROTOCOL_VERSION,
      "protocol-contract.json protocolVersion must match PROTOCOL_VERSION"
    );

    assert.strictEqual(
      fs.existsSync(manifestJsonPath),
      true,
      "host-bridge/manifest.json must exist"
    );
    const manifestJson = JSON.parse(fs.readFileSync(manifestJsonPath, "utf8"));

    assert.strictEqual(PROTOCOL_VERSION, 1, "PROTOCOL_VERSION must equal 1");

    const manifest = getBridgeManifest(hostBridgeDir);
    assert.strictEqual(manifest.protocolVersion, 1, "manifest.protocolVersion must equal 1");
    assert.match(
      manifest.protocolContractSha256 ?? "",
      /^[0-9a-f]{64}$/i,
      "manifest.protocolContractSha256 must be a valid 64-hex SHA-256"
    );
    assert.strictEqual(
      manifest.protocolContractSha256,
      manifestJson.protocolContractSha256,
      "manifest.protocolContractSha256 must match manifest.json"
    );
    assert.strictEqual(
      manifest.bridgeSourceSha256,
      manifestJson.bridgeSourceSha256,
      "manifest.bridgeSourceSha256 must match manifest.json"
    );

    const computedContractSha = computeProtocolContractSha256(hostBridgeDir);
    assert.strictEqual(
      computedContractSha,
      manifestJson.protocolContractSha256,
      `Deterministic protocolContractSha256 (${computedContractSha}) must match manifest.json (${manifestJson.protocolContractSha256})`
    );

    const computedSha = computeBridgeSourceSha256(hostBridgeDir);
    assert.strictEqual(
      computedSha,
      manifestJson.bridgeSourceSha256,
      `Deterministic SHA-256 (${computedSha}) must match manifest.json (${manifestJson.bridgeSourceSha256})`
    );

    // Verify scripts/build-host-runner.js uses the same shared digest computation
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const buildRunner = require("../../scripts/build-host-runner.js");
    assert.strictEqual(
      buildRunner.computeProtocolContractSha256(hostBridgeDir),
      computedContractSha,
      "build-host-runner.js must produce the exact same protocolContractSha256"
    );
    assert.strictEqual(
      buildRunner.computeBridgeSourceSha256(hostBridgeDir),
      computedSha,
      "build-host-runner.js must produce the exact same bridgeSourceSha256"
    );
    assert.deepStrictEqual(
      buildRunner.buildBridgeManifest(hostBridgeDir),
      manifestJson,
      "build-host-runner.js buildBridgeManifest must match manifest.json"
    );
  });

  it("Test 5: swapBinary replaces a running/locked executable without EBUSY", async () => {
    const os = await import("node:os");
    const { spawn } = await import("node:child_process");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { swapBinary } = require("../../scripts/build-host-runner.js");
    assert.strictEqual(
      typeof swapBinary,
      "function",
      "build-host-runner.js must export swapBinary"
    );

    const tmpDir = fs.mkdtempSync(path.join(os.default.tmpdir(), "swap-bin-test-"));
    const targetExe = path.join(tmpDir, "test-runner.exe");
    const newExe = path.join(tmpDir, "new-runner.exe");
    let child: ReturnType<typeof spawn> | null = null;
    try {
      // Copy current node.exe as targetExe and launch it so Windows locks the image
      fs.copyFileSync(process.execPath, targetExe);
      fs.writeFileSync(newExe, "NEW_BINARY_PAYLOAD", "utf8");

      child = spawn(targetExe, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      await new Promise((r) => setTimeout(r, 300));

      swapBinary(newExe, targetExe);
      assert.strictEqual(fs.readFileSync(targetExe, "utf8"), "NEW_BINARY_PAYLOAD");
    } finally {
      if (child && !child.killed) {
        child.kill();
      }
      await new Promise((r) => setTimeout(r, 200));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  });
});
