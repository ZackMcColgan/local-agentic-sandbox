import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFileSync } from "child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JobQueue, submitJob, type QueuedJob } from "../lib/jobQueue";
import {
  createJobWorktree,
  linkGateToolchainIntoWorktree,
  removeJobWorktree,
} from "../lib/worktree";
import { resolveTurnStatusPhase } from "../lib/chatStatus";

describe("AC1 sequential execution", () => {
  it("second job starts only after first finishes", async () => {
    const order: string[] = [];
    const q = new JobQueue();
    const slow = (job: QueuedJob) =>
      new Promise<void>((res) => {
        order.push(`start:${job.id}`);
        setTimeout(
          () => {
            order.push(`end:${job.id}`);
            res();
          },
          job.id === "A" ? 40 : 10
        );
      });
    const { settled } = submitJob(q, { id: "A", threadId: "t1", prompt: "a" }, slow);
    submitJob(q, { id: "B", threadId: "t2", prompt: "b" }, slow);
    await settled;
    assert.deepEqual(order, ["start:A", "end:A", "start:B", "end:B"]);
  });
});

describe("AC3 queue position", () => {
  it("while the first job runs, the waiting job reports position 1", async () => {
    const q = new JobQueue();
    let releaseA: () => void = () => {};
    const exec = (job: QueuedJob) =>
      job.id === "A"
        ? new Promise<void>((res) => {
            releaseA = res;
          })
        : Promise.resolve();
    submitJob(q, { id: "A", threadId: "t1", prompt: "a" }, exec);
    submitJob(q, { id: "B", threadId: "t2", prompt: "b" }, exec);
    await new Promise((r) => setTimeout(r, 10));
    const snap = q.snapshot();
    assert.equal(snap.running?.id, "A");
    assert.equal(snap.running?.position, 0);
    assert.equal(snap.queued[0].id, "B");
    assert.equal(snap.queued[0].position, 1);
    releaseA();
    await new Promise((r) => setTimeout(r, 20));
  });
  it("queued job renders 'Queued (position N)' in the UI phase reducer", () => {
    assert.equal(
      resolveTurnStatusPhase({ isStreaming: true, queuePosition: 2 }),
      "Queued (position 2)"
    );
    assert.equal(
      resolveTurnStatusPhase({
        isStreaming: true,
        queuePosition: 0,
        activeTool: "workspace_write_file",
      }),
      "Running workspace_write_file"
    );
  });
});

describe("AC2 worktree isolation", () => {
  it("second job tree contains none of first job uncommitted changes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wt-"));
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "t@t.io"], { cwd: root });
    execFileSync("git", ["config", "user.name", "t"], { cwd: root });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: root });
    fs.writeFileSync(path.join(root, "f.txt"), "base\n");
    execFileSync("git", ["add", "f.txt"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "base"], { cwd: root });
    const hA = createJobWorktree(root, "A");
    fs.writeFileSync(path.join(hA.path, "f.txt"), "uncommitted-A\n");
    fs.writeFileSync(path.join(hA.path, "new.txt"), "uncommitted-A\n");
    const hB = createJobWorktree(root, "B");
    assert.equal(fs.readFileSync(path.join(hB.path, "f.txt"), "utf8"), "base\n");
    assert.equal(fs.existsSync(path.join(hB.path, "new.txt")), false);
    removeJobWorktree(root, hA);
    removeJobWorktree(root, hB);
  });
});

describe("distinct executor per queued job", () => {
  it("invokes queued job B's own executor rather than reusing job A's executor", async () => {
    const q = new JobQueue();
    const seenByA: string[] = [];
    const seenByB: string[] = [];
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });

    q.enqueue({ id: "A", threadId: "t1", prompt: "a" });
    const drainA = q.drain(async (job) => {
      seenByA.push(job.id);
      await gateA;
    });

    await new Promise((r) => setTimeout(r, 10));
    let resolveB!: () => void;
    const doneB = new Promise<void>((r) => {
      resolveB = r;
    });

    q.enqueue({ id: "B", threadId: "t2", prompt: "b" });
    const drainB = q.drain(async (job) => {
      seenByB.push(job.id);
      resolveB();
    });

    releaseA();
    await Promise.race([
      Promise.all([drainA, drainB, doneB]),
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("queued job B executor did not run within 1000ms")), 1000)
      ),
    ]);

    assert.deepEqual(seenByA, ["A"]);
    assert.deepEqual(seenByB, ["B"]);
  });
});

describe("gate toolchain worktree linking", () => {
  function initWebUiRepo(opts: { gitignore?: string } = {}): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wt-tc-repo-"));
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["config", "user.email", "t@t.io"], { cwd: root });
    execFileSync("git", ["config", "user.name", "t"], { cwd: root });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: root });
    fs.mkdirSync(path.join(root, "web-ui"), { recursive: true });
    fs.writeFileSync(path.join(root, "web-ui", "package.json"), '{"name":"web-ui"}\n');
    if (opts.gitignore !== undefined) {
      fs.writeFileSync(path.join(root, ".gitignore"), opts.gitignore);
    }
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: root });
    return root;
  }

  function makeFakeToolchain(): string {
    const tc = fs.mkdtempSync(path.join(os.tmpdir(), "wt-tc-bin-"));
    fs.mkdirSync(path.join(tc, ".bin"), { recursive: true });
    fs.writeFileSync(path.join(tc, "marker.txt"), "gate-toolchain-ok\n");
    return tc;
  }

  function withDevNodeEnv<T>(fn: () => T): T {
    const env = process.env as Record<string, string | undefined>;
    const prev = env.NODE_ENV;
    env.NODE_ENV = "development";
    try {
      return fn();
    } finally {
      if (prev === undefined) delete env.NODE_ENV;
      else env.NODE_ENV = prev;
    }
  }

  it("links web-ui/node_modules and root node_modules in deployed env (NODE_ENV=production) and stays invisible to git", () => {
    const root = initWebUiRepo({ gitignore: "node_modules\n" });
    const tc = makeFakeToolchain();
    try {
      const h = withDevNodeEnv(() => createJobWorktree(root, "tc-deployed"));
      const res = linkGateToolchainIntoWorktree(h.path, {
        baseRepoDir: root,
        env: { NODE_ENV: "production" },
        toolchainPath: tc,
      });
      assert.equal(res.linked, true);
      assert.equal(res.reason, "linked");

      const webUiNm = path.join(h.path, "web-ui", "node_modules");
      const rootNm = path.join(h.path, "node_modules");
      assert.equal(fs.lstatSync(webUiNm).isSymbolicLink(), true);
      assert.equal(fs.lstatSync(rootNm).isSymbolicLink(), true);
      assert.equal(
        fs.readFileSync(path.join(webUiNm, "marker.txt"), "utf8"),
        "gate-toolchain-ok\n"
      );

      // Idempotent second call
      const res2 = linkGateToolchainIntoWorktree(h.path, {
        baseRepoDir: root,
        env: { NODE_ENV: "production" },
        toolchainPath: tc,
      });
      assert.equal(res2.linked, true);
      assert.equal(res2.reason, "already-linked");

      // Git isolation: invisible to git status and never staged by git add -A
      const status = execFileSync("git", ["status", "--porcelain", "-uall"], {
        cwd: h.path,
        encoding: "utf8",
      }).trim();
      assert.equal(status, "", "node_modules symlinks must be invisible to git status");

      execFileSync("git", ["add", "-A"], { cwd: h.path });
      const staged = execFileSync("git", ["diff", "--cached", "--name-only"], {
        cwd: h.path,
        encoding: "utf8",
      }).trim();
      assert.equal(staged, "", "git add -A must never stage node_modules symlinks");

      // Removal must not delete toolchain target contents
      removeJobWorktree(root, h);
      assert.equal(
        fs.readFileSync(path.join(tc, "marker.txt"), "utf8"),
        "gate-toolchain-ok\n",
        "removeJobWorktree must never delete toolchain target contents"
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(tc, { recursive: true, force: true });
    }
  });

  it("keeps symlinks invisible to git even when .gitignore only has trailing-slash node_modules/", () => {
    const root = initWebUiRepo({ gitignore: "node_modules/\n" });
    const tc = makeFakeToolchain();
    try {
      const h = withDevNodeEnv(() => createJobWorktree(root, "tc-legacy-gitignore"));
      const res = linkGateToolchainIntoWorktree(h.path, {
        baseRepoDir: root,
        env: { NODE_ENV: "production" },
        toolchainPath: tc,
      });
      assert.equal(res.linked, true);
      const status = execFileSync("git", ["status", "--porcelain", "-uall"], {
        cwd: h.path,
        encoding: "utf8",
      }).trim();
      assert.equal(status, "", "defense-in-depth info/exclude must hide symlinks from git status");
      removeJobWorktree(root, h);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(tc, { recursive: true, force: true });
    }
  });

  it("is a no-op outside deployed env (local/dev NODE_ENV unchanged)", () => {
    const root = initWebUiRepo({ gitignore: "node_modules\n" });
    const tc = makeFakeToolchain();
    try {
      const h = withDevNodeEnv(() => createJobWorktree(root, "tc-dev"));
      const resDev = linkGateToolchainIntoWorktree(h.path, {
        baseRepoDir: root,
        env: { NODE_ENV: "development" },
        toolchainPath: tc,
      });
      assert.equal(resDev.linked, false);
      assert.equal(resDev.reason, "not-deployed");
      assert.equal(fs.existsSync(path.join(h.path, "web-ui", "node_modules")), false);

      const resUnset = linkGateToolchainIntoWorktree(h.path, {
        baseRepoDir: root,
        env: {},
        toolchainPath: tc,
      });
      assert.equal(resUnset.linked, false);
      assert.equal(resUnset.reason, "not-deployed");
      removeJobWorktree(root, h);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(tc, { recursive: true, force: true });
    }
  });

  it("real node_modules in worktree or base checkout always wins over toolchain path", () => {
    const root = initWebUiRepo({ gitignore: "node_modules\n" });
    const tc = makeFakeToolchain();
    try {
      const h1 = withDevNodeEnv(() => createJobWorktree(root, "tc-real-wt"));
      const realWtNm = path.join(h1.path, "web-ui", "node_modules");
      fs.mkdirSync(realWtNm, { recursive: true });
      fs.writeFileSync(path.join(realWtNm, "real.txt"), "local-dev\n");

      const res1 = linkGateToolchainIntoWorktree(h1.path, {
        baseRepoDir: root,
        env: { NODE_ENV: "production" },
        toolchainPath: tc,
      });
      assert.equal(res1.linked, false);
      assert.equal(res1.reason, "real-node-modules-present");
      assert.equal(fs.lstatSync(realWtNm).isSymbolicLink(), false);
      assert.equal(fs.readFileSync(path.join(realWtNm, "real.txt"), "utf8"), "local-dev\n");
      removeJobWorktree(root, h1);

      // Now place real node_modules in base checkout (monorepo hoisted layout)
      fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
      const h2 = withDevNodeEnv(() => createJobWorktree(root, "tc-real-base"));
      const res2 = linkGateToolchainIntoWorktree(h2.path, {
        baseRepoDir: root,
        env: { NODE_ENV: "production" },
        toolchainPath: tc,
      });
      assert.equal(res2.linked, false);
      assert.equal(res2.reason, "real-node-modules-present");
      assert.equal(fs.existsSync(path.join(h2.path, "web-ui", "node_modules")), false);
      removeJobWorktree(root, h2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(tc, { recursive: true, force: true });
    }
  });
});
