import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MemoryFactsStore } from "../lib/memoryFacts";

describe("MemoryFactsStore", () => {
  let tmpDir: string;
  let store: MemoryFactsStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "memory-facts-test-"));
    store = new MemoryFactsStore(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("sets and gets facts, persisting across restarts", () => {
    const created = store.set("preferred-shell", { value: "powershell", tags: ["env"] });
    assert.equal(created.key, "preferred-shell");
    assert.equal(created.value, "powershell");
    assert.deepEqual(created.tags, ["env"]);
    assert.ok(created.createdAt);

    const fetched = store.get("preferred-shell");
    assert.deepEqual(fetched, created);

    // Re-instantiate from the same directory to verify persistence.
    const reloaded = new MemoryFactsStore(tmpDir);
    assert.equal(reloaded.get("preferred-shell")?.value, "powershell");
    assert.equal(reloaded.list().length, 1);
  });

  it("upserts on repeated set, preserving createdAt and bumping updatedAt", () => {
    const first = store.set("k", { value: "v1" });
    const second = store.set("k", { value: "v2" });
    assert.equal(second.value, "v2");
    assert.equal(second.createdAt, first.createdAt);
    assert.ok(second.updatedAt >= first.updatedAt);
    assert.equal(store.list().filter((f) => f.key === "k").length, 1);
  });

  it("lists all facts and returns [] when empty", () => {
    assert.deepEqual(store.list(), []);
    store.set("a", { value: "1" });
    store.set("b", { value: "2" });
    const keys = store
      .list()
      .map((f) => f.key)
      .sort();
    assert.deepEqual(keys, ["a", "b"]);
    assert.equal(store.get("missing"), undefined);
  });

  it("rejects empty key and empty value", () => {
    assert.throws(() => store.set("", { value: "x" }), /requires a key/);
    assert.throws(() => store.set("k", { value: "   " }), /non-empty string value/);
    assert.throws(
      () => store.set("k", { value: 42 as unknown as string }),
      /non-empty string value/
    );
  });

  it("normalizes and filters tags", () => {
    const fact = store.set("k", { value: "v", tags: ["  a  ", "", "b"] });
    assert.deepEqual(fact.tags, ["a", "b"]);
  });

  it("quarantines a corrupt facts.json", () => {
    fs.writeFileSync(path.join(tmpDir, "facts.json"), "{not-json", "utf8");
    assert.deepEqual(store.list(), []);
    assert.ok(store.getLastQuarantinePath());
    assert.ok(fs.existsSync(store.getLastQuarantinePath()!));
  });
});
