import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ThreadStore } from "../lib/threads/threadStore";

describe("BUG v7 regression: completed turns must never be stamped incomplete after answer delivery", () => {
  it("overwrites streaming snapshot status with completed on final addMessage and stays completed on getThread", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-complete-v7-"));
    try {
      const store = new ThreadStore(tmpDir);
      const thread = store.createThread({ title: "Weather check" });

      store.addMessage(thread.id, {
        id: "u1",
        role: "user",
        content: "What is the weather?",
        timestamp: new Date().toISOString(),
      });

      // Simulate streamSnapshot writing a streaming message during generation
      store.addMessage(thread.id, {
        id: "a1",
        role: "assistant",
        content: "It is 72°F and sunny.",
        status: "streaming",
        timestamp: new Date().toISOString(),
      });

      // Finalize without explicit status (legacy caller) -> must not inherit "streaming"
      store.addMessage(thread.id, {
        id: "a1",
        role: "assistant",
        content: "It is 72°F and sunny in Spanish Fort, AL.",
        timestamp: new Date().toISOString(),
      });

      const reloaded = await store.getThread(thread.id);
      assert.ok(reloaded);
      const assistant = reloaded.messages.find((m) => m.id === "a1");
      assert.ok(assistant);
      assert.equal(assistant.status, "completed");
      assert.equal(assistant.content.includes("Turn incomplete"), false);
      assert.equal(reloaded.status, "completed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("self-heals legacy completed threads with stale streaming message status instead of stamping Turn incomplete", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-heal-v7-"));
    try {
      const store = new ThreadStore(tmpDir);
      const thread = store.createThread({ title: "Legacy completed thread" });
      const filePath = path.join(tmpDir, `${thread.id}.json`);
      const onDisk = JSON.parse(fs.readFileSync(filePath, "utf8"));
      onDisk.status = "completed";
      onDisk.messages = [
        { id: "u1", role: "user", content: "hi", timestamp: new Date().toISOString() },
        {
          id: "a1",
          role: "assistant",
          content: "Complete delivered answer.",
          status: "streaming",
          timestamp: new Date().toISOString(),
        },
      ];
      fs.writeFileSync(filePath, JSON.stringify(onDisk, null, 2));

      const reloaded = await store.getThread(thread.id);
      assert.ok(reloaded);
      const assistant = reloaded.messages.find((m) => m.id === "a1");
      assert.ok(assistant);
      assert.equal(assistant.status, "completed");
      assert.equal(assistant.content, "Complete delivered answer.");
      assert.equal(reloaded.status, "completed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("still marks genuinely interrupted active streaming turns as incomplete", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "thread-interrupt-v7-"));
    try {
      const store = new ThreadStore(tmpDir);
      const thread = store.createThread({ title: "Interrupted thread" });
      store.addMessage(thread.id, {
        id: "a1",
        role: "assistant",
        content: "Partial output before crash",
        status: "streaming",
        timestamp: new Date().toISOString(),
      });

      const reloaded = await store.getThread(thread.id);
      assert.ok(reloaded);
      const assistant = reloaded.messages.find((m) => m.id === "a1");
      assert.ok(assistant);
      assert.equal(assistant.status, "incomplete");
      assert.equal(assistant.content.includes("⚠️ [Turn incomplete:"), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
