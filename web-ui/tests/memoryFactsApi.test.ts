import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";
import { MAX_FACT_VALUE_CHARS } from "../lib/memory/facts.js";

describe("/api/memory - GET/POST facts route", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memfacts-api-"));
  const originalPath = process.env.MEMORY_FACTS_PATH;
  process.env.MEMORY_FACTS_PATH = path.join(dir, "memory-facts.json");

  after(() => {
    if (originalPath) process.env.MEMORY_FACTS_PATH = originalPath;
    else delete process.env.MEMORY_FACTS_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("GET on missing store returns empty facts list", async () => {
    const { GET } = await import("../app/api/memory/route.js");
    const res = await GET();
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.deepEqual(json.facts, []);
  });

  it("POST upserts a fact and GET returns it", async () => {
    const { GET, POST } = await import("../app/api/memory/route.js");
    const res = await POST(
      new Request("http://localhost/api/memory", {
        method: "POST",
        body: JSON.stringify({ key: "preferred-vm", value: "Proxmox node pve1" }),
      })
    );
    assert.equal(res.status, 200);
    const created = await res.json();
    assert.equal(created.facts.length, 1);
    assert.equal(created.facts[0].key, "preferred-vm");
    assert.equal(created.facts[0].value, "Proxmox node pve1");

    const again = await (await GET()).json();
    assert.equal(again.facts.length, 1);
  });

  it("POST with the same key updates in place, never duplicates", async () => {
    const { GET, POST } = await import("../app/api/memory/route.js");
    await POST(
      new Request("http://localhost/api/memory", {
        method: "POST",
        body: JSON.stringify({ key: "preferred-vm", value: "updated value" }),
      })
    );
    const json = await (await GET()).json();
    assert.equal(json.facts.length, 1);
    assert.equal(json.facts[0].value, "updated value");
  });

  it("POST with delete: true removes the fact", async () => {
    const { GET, POST } = await import("../app/api/memory/route.js");
    const res = await POST(
      new Request("http://localhost/api/memory", {
        method: "POST",
        body: JSON.stringify({ key: "preferred-vm", delete: true }),
      })
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.deepEqual(json.facts, []);
  });

  it("POST with a non-string/empty key returns 400", async () => {
    const { POST } = await import("../app/api/memory/route.js");
    const res = await POST(
      new Request("http://localhost/api/memory", {
        method: "POST",
        body: JSON.stringify({ key: "", value: "orphan" }),
      })
    );
    assert.equal(res.status, 400);
  });

  it("POST with an oversized value returns 400 and writes nothing", async () => {
    const { GET, POST } = await import("../app/api/memory/route.js");
    const before = await (await GET()).json();
    const res = await POST(
      new Request("http://localhost/api/memory", {
        method: "POST",
        body: JSON.stringify({ key: "big", value: "x".repeat(MAX_FACT_VALUE_CHARS + 1) }),
      })
    );
    assert.equal(res.status, 400);
    const afterJson = await (await GET()).json();
    assert.deepEqual(afterJson.facts, before.facts);
  });
});
