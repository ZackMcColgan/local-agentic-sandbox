#!/usr/bin/env node
/**
 * Builds the standalone Pi Worker child-process bundle (`host-bridge/dist/piWorker.cjs`)
 * using esbuild so Next.js standalone server routes and supervisors can spawn an
 * isolated Node.js child worker without touching webpack chunks or falling back
 * in-process.
 */

const fs = require("fs");
const path = require("path");

const hostBridgeDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(hostBridgeDir, "..");
const distDir = path.join(hostBridgeDir, "dist");
const entryPath = path.join(hostBridgeDir, "harness", "piWorker.ts");
const outPath = path.join(distDir, "piWorker.cjs");

function loadEsbuild() {
  try {
    return require("esbuild");
  } catch {
    const candidates = [
      path.resolve(repoRoot, "node_modules/esbuild"),
      path.resolve(repoRoot, "web-ui/node_modules/esbuild"),
      path.resolve(repoRoot, "browser-mcp/node_modules/esbuild"),
    ];
    for (const candidate of candidates) {
      try {
        return require(candidate);
      } catch {
        // try next candidate
      }
    }
  }
  throw new Error("esbuild not found in workspace node_modules");
}

function buildPiWorker() {
  if (!fs.existsSync(entryPath)) {
    throw new Error(`Pi worker entrypoint not found: ${entryPath}`);
  }
  fs.mkdirSync(distDir, { recursive: true });
  const esbuild = loadEsbuild();
  esbuild.buildSync({
    entryPoints: [entryPath],
    bundle: true,
    platform: "node",
    target: "node22",
    outfile: outPath,
    format: "cjs",
    external: ["@earendil-works/pi-coding-agent"],
    logLevel: "warning",
  });
  return outPath;
}

if (require.main === module) {
  const result = buildPiWorker();
  process.stdout.write(`Built Pi worker bundle: ${result}\n`);
}

module.exports = { buildPiWorker, outPath };
