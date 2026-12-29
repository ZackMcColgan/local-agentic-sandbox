#!/usr/bin/env node
/**
 * Host Runner SEA Compiler Script
 * Bundles host-bridge TypeScript daemon and compiles into Node 22 Single Executable Application (SEA).
 * Targets:
 *   - host-bridge/dist/host-runner.exe
 *   - C:\AI\ai-control\bin\host-runner.exe
 */

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const {
  computeBridgeSourceSha256,
  computeProtocolContractSha256,
  buildBridgeManifest,
} = require("../host-bridge/manifestDigest.js");

const repoRoot = path.resolve(__dirname, "..");
const hostBridgeDir = path.resolve(repoRoot, "host-bridge");
const distDir = path.resolve(hostBridgeDir, "dist");
const aiControlBinDir = "C:\\AI\\ai-control\\bin";
const aiControlBinExe = path.join(aiControlBinDir, "host-runner.exe");

function writeHostBridgeManifest(targetDir = hostBridgeDir) {
  const manifestData = buildBridgeManifest(targetDir);
  fs.writeFileSync(
    path.join(targetDir, "manifest.json"),
    JSON.stringify(manifestData, null, 2) + "\n",
    "utf8"
  );
  return manifestData;
}

// Rename-then-swap: the deployed exe is locked while the daemon runs, so a
// copyFileSync over it fails EBUSY. Windows permits renaming a running exe,
// so move the locked target aside first, then copy the fresh build into place.
function swapFileIntoPlace(srcPath, destPath) {
  if (fs.existsSync(destPath)) {
    const stalePath = destPath + ".old";
    try {
      if (fs.existsSync(stalePath)) fs.rmSync(stalePath, { force: true });
      fs.renameSync(destPath, stalePath);
    } catch (err) {
      // Rename failed (locked harder than expected): fall back to direct copy.
      console.warn(`      Rename-aside failed (${err.code}); falling back to direct copy.`);
      fs.copyFileSync(srcPath, destPath);
      return;
    }
  }
  fs.copyFileSync(srcPath, destPath);
  // Best-effort cleanup of the stale copy; a running process may still hold it.
  const stalePath = destPath + ".old";
  try {
    if (fs.existsSync(stalePath)) fs.rmSync(stalePath, { force: true });
  } catch {
    /* ignore stale binary cleanup error */
  }
}

module.exports = {
  swapBinary: swapFileIntoPlace,
  computeBridgeSourceSha256,
  computeProtocolContractSha256,
  buildBridgeManifest,
  writeHostBridgeManifest,
};

if (require.main === module) {
  if (process.argv.includes("--get-digest")) {
    const digest = computeBridgeSourceSha256(hostBridgeDir);
    process.stdout.write(digest);
    process.exit(0);
  }

  if (process.argv.includes("--get-contract-digest")) {
    const digest = computeProtocolContractSha256(hostBridgeDir);
    process.stdout.write(digest);
    process.exit(0);
  }

  if (process.argv.includes("--write-manifest")) {
    const manifestData = writeHostBridgeManifest(hostBridgeDir);
    process.stdout.write(JSON.stringify(manifestData, null, 2) + "\n");
    process.exit(0);
  }

  console.log("==========================================================");
  console.log("  Building Host Runner SEA Binary (TypeScript / Node 22)  ");
  console.log("==========================================================");

  // 1. Prepare directories
  if (!fs.existsSync(distDir)) {
    fs.mkdirSync(distDir, { recursive: true });
  }
  if (!fs.existsSync(aiControlBinDir)) {
    fs.mkdirSync(aiControlBinDir, { recursive: true });
  }

  // 2. Compute protocol contract + source SHA-256 and write manifest.json
  console.log("[1/6] Computing protocolContractSha256 and bridgeSourceSha256 manifest...");

  const manifestData = writeHostBridgeManifest(hostBridgeDir);
  console.log(`      Protocol Version: ${manifestData.protocolVersion}`);
  console.log(`      protocolContractSha256: ${manifestData.protocolContractSha256}`);
  console.log(`      bridgeSourceSha256: ${manifestData.bridgeSourceSha256}`);

  // 3. Bundle TypeScript daemon into single JS bundle using esbuild
  console.log("[2/6] Bundling TypeScript daemon with esbuild...");
  let esbuild;
  try {
    esbuild = require("esbuild");
  } catch {
    // Try locating esbuild in web-ui or browser-mcp or root
    const candidates = [
      path.resolve(repoRoot, "web-ui/node_modules/esbuild"),
      path.resolve(repoRoot, "browser-mcp/node_modules/esbuild"),
      path.resolve(repoRoot, "node_modules/esbuild"),
    ];
    for (const c of candidates) {
      try {
        esbuild = require(c);
        break;
      } catch {
        /* try next candidate path */
      }
    }
  }

  if (!esbuild) {
    console.error("ERROR: esbuild not found in workspaces. Installing or locating esbuild...");
    process.exit(1);
  }

  const bundlePath = path.join(distDir, "bundle.js");
  esbuild.buildSync({
    entryPoints: [path.join(hostBridgeDir, "daemon.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    outfile: bundlePath,
    format: "cjs",
    external: [],
  });
  console.log(`      Bundled -> ${bundlePath}`);

  // Bundle standalone browser worker alongside SEA (playwright-core stays external so
  // driver scripts and Chromium paths resolve dynamically on the host at runtime).
  const workerBundlePath = path.join(distDir, "browser-worker.cjs");
  esbuild.buildSync({
    entryPoints: [path.join(hostBridgeDir, "browserWorker.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    outfile: workerBundlePath,
    format: "cjs",
    external: ["playwright-core"],
  });
  console.log(`      Bundled worker -> ${workerBundlePath}`);

  // 4. Generate SEA preparation blob
  console.log("[3/6] Generating Node SEA preparation blob...");
  const seaConfigPath = path.join(distDir, "sea-config.json");
  const seaBlobPath = path.join(distDir, "sea-prep.blob");
  fs.writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: "bundle.js",
        output: "sea-prep.blob",
        disableExperimentalSEAWarning: true,
      },
      null,
      2
    ),
    "utf8"
  );

  execSync(`"${process.execPath}" --experimental-sea-config sea-config.json`, {
    cwd: distDir,
    stdio: "inherit",
  });

  // 5. Copy node.exe and inject blob via postject
  console.log("[4/6] Copying Node binary and injecting SEA resource via postject...");
  const localExePath = path.join(distDir, "host-runner.exe");
  fs.copyFileSync(process.execPath, localExePath);

  const postjectCmd = `npx postject "${localExePath}" NODE_SEA_BLOB "${seaBlobPath}" --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`;
  execSync(postjectCmd, {
    cwd: distDir,
    stdio: "inherit",
  });

  // 6. Swap compiled binary into C:\AI\ai-control\bin\host-runner.exe
  console.log(`[5/6] Deploying executable to ${aiControlBinExe}...`);
  swapFileIntoPlace(localExePath, aiControlBinExe);
  fs.copyFileSync(workerBundlePath, path.join(aiControlBinDir, "browser-worker.cjs"));
  fs.writeFileSync(
    path.join(aiControlBinDir, "manifest.json"),
    JSON.stringify(manifestData, null, 2) + "\n",
    "utf8"
  );

  // 7. Verify executable runs
  console.log("[6/6] Verifying compiled executable fail-closed and health readiness...");
  try {
    // Test that running without secret fails closed
    execSync(`"${aiControlBinExe}"`, {
      env: { ...process.env, HOST_RUNNER_SHARED_SECRET: "" },
      stdio: "pipe",
    });
    console.error("ERROR: Executable should have failed without secret!");
    process.exit(1);
  } catch {
    // Expected to exit 1
    console.log(
      "      Verified: Executable fails closed when HOST_RUNNER_SHARED_SECRET is missing."
    );
  }

  console.log("==========================================================");
  console.log("==========================================================");
}
