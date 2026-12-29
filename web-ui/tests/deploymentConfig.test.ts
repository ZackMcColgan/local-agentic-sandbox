import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

describe("Phase 3 — Item 1 & 3: Deployment Configuration Suite", () => {
  const findRepoRoot = (): string => {
    let cur = __dirname;
    while (cur !== path.dirname(cur)) {
      if (fs.existsSync(path.join(cur, "deploy/k8s/web-ui.yaml"))) {
        return cur;
      }
      cur = path.dirname(cur);
    }
    return path.resolve(__dirname, "../..");
  };

  it("deploy/k8s/web-ui.yaml configures read-only root filesystem with explicit non-root UID", () => {
    const root = findRepoRoot();
    const k8sDeployContent = fs.readFileSync(path.join(root, "deploy/k8s/web-ui.yaml"), "utf8");

    assert.ok(
      k8sDeployContent.includes("runAsNonRoot: true"),
      "deploy/k8s/web-ui.yaml must define runAsNonRoot: true"
    );
    assert.ok(
      k8sDeployContent.includes("runAsUser: 1001"),
      "deploy/k8s/web-ui.yaml must define explicit non-root runAsUser: 1001"
    );
  });

  it("web-ui/Dockerfile contains nextjs non-root user setup and chown static assets", () => {
    const root = findRepoRoot();
    const dockerfileContent = fs.readFileSync(path.join(root, "web-ui/Dockerfile"), "utf8");

    assert.ok(
      dockerfileContent.includes("addgroup --system --gid 1001 nodejs"),
      "Dockerfile must define nodejs group with gid 1001"
    );
    assert.ok(
      dockerfileContent.includes("adduser --system --uid 1001 nextjs"),
      "Dockerfile must define nextjs user with uid 1001"
    );
    assert.ok(
      dockerfileContent.includes("--chown=nextjs:nodejs"),
      "Dockerfile must set static asset ownership with --chown=nextjs:nodejs"
    );
    assert.ok(dockerfileContent.includes("USER nextjs"), "Dockerfile must declare USER nextjs");
    assert.ok(
      dockerfileContent.includes("/opt/gate-toolchain/node_modules"),
      "Dockerfile must provision pruned gate toolchain at /opt/gate-toolchain/node_modules"
    );
    assert.ok(
      dockerfileContent.includes("/opt/gate-toolchain/node_modules/.bin"),
      "Dockerfile must add /opt/gate-toolchain/node_modules/.bin to PATH"
    );
  });

  it("deploy/k8s/web-ui.yaml drops ALL capabilities in securityContext", () => {
    const root = findRepoRoot();
    const k8sDeployContent = fs.readFileSync(path.join(root, "deploy/k8s/web-ui.yaml"), "utf8");

    assert.ok(
      k8sDeployContent.includes("drop:") && k8sDeployContent.includes("- ALL"),
      "deploy/k8s/web-ui.yaml must contain drop ALL capabilities block"
    );
  });

  it("Makefile k8s-build builds with repo root context (-f web-ui/Dockerfile .)", () => {
    const root = findRepoRoot();
    const makefileContent = fs.readFileSync(path.join(root, "Makefile"), "utf8");

    assert.ok(
      makefileContent.includes("-f web-ui/Dockerfile ."),
      "Makefile k8s-build target must build with repo root context: -f web-ui/Dockerfile ."
    );
  });

  it("deploy/k8s/web-ui.yaml configures served swift-qwen4-35b-a3b-gsq-iq3_xxs on strata :11434 without legacy flash-next or gyro references", () => {
    const root = findRepoRoot();
    const k8sDeployContent = fs.readFileSync(path.join(root, "deploy/k8s/web-ui.yaml"), "utf8");

    assert.ok(
      k8sDeployContent.includes("swift-qwen4-35b-a3b-gsq-iq3_xxs"),
      "deploy/k8s/web-ui.yaml must configure swift-qwen4-35b-a3b-gsq-iq3_xxs"
    );
    assert.ok(
      k8sDeployContent.includes("MODEL_NAME"),
      "deploy/k8s/web-ui.yaml must set MODEL_NAME"
    );
    assert.ok(
      k8sDeployContent.includes("http://llm-service:11434"),
      "deploy/k8s/web-ui.yaml must target http://llm-service:11434"
    );
    for (const rel of [
      "deploy/k8s/web-ui.yaml",
      "scripts/lan-bridge.js",
      "scripts/start-strata.ps1",
      "scripts/stop-strata.ps1",
    ]) {
      const text = fs.readFileSync(path.join(root, rel), "utf8");
      assert.ok(
        !/qwen3\.8-flash-next|\bgyro\b/i.test(text),
        `${rel} must not contain stale qwen3.8-flash-next or gyro references`
      );
    }
  });

  it("deploy/k8s/web-ui.yaml persists RUN_LEDGER_DB_PATH and USER_PROFILE_PATH onto /workspace/.agent", () => {
    const root = findRepoRoot();
    const k8sDeployContent = fs.readFileSync(path.join(root, "deploy/k8s/web-ui.yaml"), "utf8");

    assert.match(
      k8sDeployContent,
      /name:\s*RUN_LEDGER_DB_PATH[\s\S]*?value:\s*"\/workspace\/\.agent\/runs\.db"/,
      "deploy/k8s/web-ui.yaml must set RUN_LEDGER_DB_PATH to /workspace/.agent/runs.db"
    );
    assert.match(
      k8sDeployContent,
      /name:\s*USER_PROFILE_PATH[\s\S]*?value:\s*"\/workspace\/\.agent\/settings\/user_profile\.json"/,
      "deploy/k8s/web-ui.yaml must set USER_PROFILE_PATH to /workspace/.agent/settings/user_profile.json"
    );
  });
});
