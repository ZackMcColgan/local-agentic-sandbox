import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHostServer } from "../../host-bridge/server";
import {
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_READ_BYTES,
  parseImageDimensions,
  readHostImage,
} from "../../host-bridge/imageRead";
import {
  DEFAULT_IMAGE_STRIP_TRIGGER,
  DEFAULT_MAX_RECENT_FULL_IMAGES,
  measureMessagesChars,
  stripOldImagePayloads,
} from "../lib/agent/context";
import { runAgentLoop } from "../lib/agent/loop";
import {
  createOpenAiModelClient,
  serializeMessageForWire,
  type AgentMessage,
  type AgentMessageContentPart,
} from "../lib/agent/modelClient";
import {
  loadAgentRecoveryState,
  MAX_RECOVERY_MESSAGES_BYTES,
  saveAgentRecoveryState,
} from "../lib/agent/recoveryState";
import { MINIMAL_HOST_AGENT_TOOL_NAMES, type HostToolExecutor } from "../lib/agent/tools";
import {
  detectVisualCriteriaInBrief,
  evaluateVisualFinishGate,
  isProgressBookkeepingPath,
} from "../lib/agent/visualGate";
import { verifyAgentWork } from "../lib/agent/verifier";
import { estimateTokens, IMAGE_PART_ESTIMATED_CHARS } from "../lib/contextBudget";
import { getHostSettings, setHostSettings } from "../lib/hostSettings";
import { isMultimodalContentParts, normalizeOpenAIMessages } from "../lib/llm/provider";
import { OvernightSupervisor } from "../lib/subagents/supervisor";
import { ThreadStore } from "../lib/threads/threadStore";
import type { TaskManifest } from "../lib/subagents/types";

const BRIDGE_SECRET = "host-vision-loop-test-secret-key-at-least-32-chars";

/**
 * Builds a minimal syntactically valid PNG header + IHDR chunk for dimension tests.
 */
function buildSyntheticPng(width: number, height: number, extraPayloadBytes = 0): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from("IHDR", "ascii");
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // RGB
  const ihdrCrc = Buffer.alloc(4);
  const extra = extraPayloadBytes > 0 ? Buffer.alloc(extraPayloadBytes, 0x41) : Buffer.alloc(0);
  const iend = Buffer.from([
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, ihdrCrc, extra, iend]);
}

/**
 * Builds a minimal JPEG buffer with SOI + SOF0 segment declaring (width x height) + EOI.
 */
function buildSyntheticJpeg(width: number, height: number): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  // SOF0 marker (0xFF, 0xC0), length 11, precision 8, height (2B), width (2B), 1 component (3B)
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(11, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1;
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, sof0, eoi]);
}

function createBridgeExecutor(port: number): HostToolExecutor {
  return (tool, args) =>
    new Promise((resolve, reject) => {
      const payload = JSON.stringify({ tool, args });
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/execute",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
            "X-Host-Runner-Secret": BRIDGE_SECRET,
          },
        },
        (res) => {
          let body = "";
          res.on("data", (chunk) => {
            body += chunk.toString("utf8");
          });
          res.on("end", () => {
            try {
              resolve(JSON.parse(body) as Record<string, unknown>);
            } catch (err) {
              reject(err);
            }
          });
        }
      );
      req.on("error", reject);
      req.write(payload);
      req.end();
    });
}

async function withHostBridge(
  fn: (port: number, executor: HostToolExecutor) => Promise<void>
): Promise<void> {
  const { server } = createHostServer({ port: 0, sharedSecret: BRIDGE_SECRET, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await fn(address.port, createBridgeExecutor(address.port));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("Rung 2 — Host vision loop: host_read_image, multimodal passthrough, compaction, and visual finish gate", () => {
  describe("1. host_read_image guardrails & bridge dispatch", () => {
    it("reads valid PNG and JPEG images, parses dimensions, and enforces actionable size/dimension guardrails", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-img-read-"));
      try {
        const goodPng = path.join(tmpDir, "clean.png");
        const goodJpg = path.join(tmpDir, "clean.jpg");
        const widePng = path.join(tmpDir, "too-wide.png");
        const megaPng = path.join(tmpDir, "too-many-pixels.png");
        const bigBytesPng = path.join(tmpDir, "too-big-bytes.png");
        const badSigPng = path.join(tmpDir, "corrupt.png");
        const txtFile = path.join(tmpDir, "notes.txt");

        const pngBuf = buildSyntheticPng(780, 1688);
        const jpgBuf = buildSyntheticJpeg(1280, 720);
        fs.writeFileSync(goodPng, pngBuf);
        fs.writeFileSync(goodJpg, jpgBuf);
        fs.writeFileSync(widePng, buildSyntheticPng(MAX_IMAGE_DIMENSION + 100, 500));
        fs.writeFileSync(megaPng, buildSyntheticPng(3500, 3500)); // 12.25 MP > 8 MP
        fs.writeFileSync(bigBytesPng, buildSyntheticPng(800, 600, 2048));
        fs.writeFileSync(badSigPng, Buffer.from("not a real png"));
        fs.writeFileSync(txtFile, "hello");

        assert.deepEqual(parseImageDimensions(pngBuf, "image/png"), { width: 780, height: 1688 });
        assert.deepEqual(parseImageDimensions(jpgBuf, "image/jpeg"), { width: 1280, height: 720 });

        // Unit check custom small byte limit
        const oversizedBytes = readHostImage(bigBytesPng, tmpDir, { maxBytes: 512 });
        assert.equal(oversizedBytes.success, false);
        assert.match(oversizedBytes.error || "", /exceeds size limit/i);
        assert.match(oversizedBytes.error || "", /downscale|re-encode/i);

        // Live createHostServer HTTP /execute checks
        await withHostBridge(async (_port, executor) => {
          const resPng = await executor("host_read_image", { path: goodPng });
          assert.equal(resPng.success, true);
          assert.equal(resPng.mimeType, "image/png");
          assert.equal(resPng.width, 780);
          assert.equal(resPng.height, 1688);
          assert.equal(resPng.bytes, pngBuf.length);
          assert.equal(resPng.base64, pngBuf.toString("base64"));

          const resJpg = await executor("host_read_image", { path: goodJpg });
          assert.equal(resJpg.success, true);
          assert.equal(resJpg.mimeType, "image/jpeg");
          assert.equal(resJpg.width, 1280);
          assert.equal(resJpg.height, 720);

          const resWide = await executor("host_read_image", { path: widePng });
          assert.equal(resWide.success, false);
          assert.match(String(resWide.error || ""), /exceeds dimension limit/i);
          assert.match(String(resWide.error || ""), /downscale|crop/i);

          const resMega = await executor("host_read_image", { path: megaPng });
          assert.equal(resMega.success, false);
          assert.match(String(resMega.error || ""), /exceeds dimension limit/i);
          assert.match(String(resMega.error || ""), new RegExp(String(MAX_IMAGE_PIXELS)));

          const resCorrupt = await executor("host_read_image", { path: badSigPng });
          assert.equal(resCorrupt.success, false);
          assert.match(String(resCorrupt.error || ""), /invalid or corrupted/i);

          const resTxt = await executor("host_read_image", { path: txtFile });
          assert.equal(resTxt.success, false);
          assert.match(String(resTxt.error || ""), /unsupported image format/i);

          const resMissing = await executor("host_read_image", {
            path: path.join(tmpDir, "missing.png"),
          });
          assert.equal(resMissing.success, false);
          assert.match(String(resMissing.error || ""), /not found/i);
        });

        assert.equal(MAX_IMAGE_READ_BYTES, 4 * 1024 * 1024);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("2. Multimodal passthrough (modelClient + LlamaCppProvider)", () => {
    it("carries image_url tool contentParts intact to Strata HTTP body without JSON-stringifying while leaving text tools unchanged", async () => {
      const fakeDataUrl = `data:image/png;base64,${buildSyntheticPng(320, 240).toString("base64")}`;
      const imageParts: AgentMessageContentPart[] = [
        { type: "text", text: "Image loaded: shot.png (320x240)" },
        { type: "image_url", image_url: { url: fakeDataUrl } },
      ];

      // Direct serializer + normalizer checks
      const wireImgTool = serializeMessageForWire({
        role: "tool",
        tool_call_id: "call_img",
        name: "host_read_image",
        content: "Image loaded: shot.png (320x240)",
        contentParts: imageParts,
      });
      assert.ok(Array.isArray(wireImgTool.content), "wire tool content must be an array");
      assert.equal(isMultimodalContentParts(wireImgTool.content), true);

      const wireTextTool = serializeMessageForWire({
        role: "tool",
        tool_call_id: "call_txt",
        name: "host_read_file",
        content: "1 | hello",
      });
      assert.equal(typeof wireTextTool.content, "string");
      assert.equal(wireTextTool.content, "1 | hello");

      const normalized = normalizeOpenAIMessages([
        { role: "system", content: "sys" },
        { role: "user", content: "inspect" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_txt",
              type: "function",
              function: { name: "host_read_file", arguments: "{}" },
            },
            {
              id: "call_img",
              type: "function",
              function: { name: "host_read_image", arguments: "{}" },
            },
            { id: "call_obj", type: "function", function: { name: "custom", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call_txt", content: "plain text output" },
        { role: "tool", tool_call_id: "call_img", content: imageParts },
        {
          role: "tool",
          tool_call_id: "call_obj",
          content: { arbitrary: 123 } as unknown as string,
        },
      ]);

      assert.equal(normalized[3].content, "plain text output");
      assert.ok(
        Array.isArray(normalized[4].content),
        "normalizeOpenAIMessages must preserve multimodal array on role:tool"
      );
      assert.deepEqual(normalized[4].content, imageParts);
      assert.equal(
        normalized[5].content,
        JSON.stringify({ arbitrary: 123 }),
        "non-multimodal object content still falls back to JSON.stringify"
      );

      // End-to-end through createOpenAiModelClient -> LlamaCppProvider.streamChat -> fetch body
      let capturedBody: {
        messages?: Array<{ role?: string; tool_call_id?: string; content?: unknown }>;
      } | null = null;
      const client = createOpenAiModelClient({
        baseUrl: "http://127.0.0.1:11434",
        model: "swift-qwen4-35b-a3b-gsq-iq3_xxs",
        env: { LLM_ENGINE: "strata" },
        fetchImpl: (async (_url, init) => {
          capturedBody = JSON.parse(String(init?.body || "{}"));
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[{"delta":{"content":"Looks clean"},"finish_reason":"stop"}],"usage":{"prompt_tokens":730,"completion_tokens":20,"total_tokens":750}}\n\n'
                )
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }) as typeof fetch,
      });

      const turn = await client({
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "inspect" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "c1",
                type: "function",
                function: { name: "host_read_file", arguments: '{"path":"a.txt"}' },
              },
              {
                id: "c2",
                type: "function",
                function: { name: "host_read_image", arguments: '{"path":"shot.png"}' },
              },
            ],
          },
          { role: "tool", tool_call_id: "c1", name: "host_read_file", content: "text result" },
          {
            role: "tool",
            tool_call_id: "c2",
            name: "host_read_image",
            content: "Image loaded: shot.png",
            contentParts: imageParts,
          },
        ],
        tools: [],
      });

      assert.equal(turn.content, "Looks clean");
      assert.ok(capturedBody && Array.isArray((capturedBody as { messages?: unknown[] }).messages));
      const sentMsgs = (
        capturedBody as {
          messages: Array<{ role?: string; tool_call_id?: string; content?: unknown }>;
        }
      ).messages;
      const sentText = sentMsgs.find((m) => m.tool_call_id === "c1");
      const sentImg = sentMsgs.find((m) => m.tool_call_id === "c2");
      assert.equal(sentText?.content, "text result");
      assert.ok(Array.isArray(sentImg?.content), "HTTP wire body must keep image content as array");
      assert.deepEqual(sentImg?.content, imageParts);
    });
  });

  describe("3. Context hygiene: image token estimation, stripping, and recovery persistence", () => {
    it("bounds image token/char estimates, preserves <=2 images untouched for KV prefix cache, strips older images to stubs, and strips all base64 from recovery state", () => {
      // Simulate 4 ~900 KB base64 screenshots (~1.2 MB b64 each)
      const bigBase64 = "A".repeat(1_200_000);
      const makeImgToolMsg = (idx: number): AgentMessage => ({
        role: "tool",
        tool_call_id: `call_img_${idx}`,
        name: "host_read_image",
        content: `Image loaded: C:\\shots\\shot_${idx}.png (780x1688, 900000 bytes, image/png).`,
        contentParts: [
          {
            type: "text",
            text: `Image loaded: C:\\shots\\shot_${idx}.png (780x1688, 900000 bytes, image/png).`,
          },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${bigBase64}` },
          },
        ],
      });

      const twoImagesHistory: AgentMessage[] = [
        { role: "system", content: "system prompt" },
        { role: "user", content: "goal" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_img_1",
              type: "function",
              function: { name: "host_read_image", arguments: '{"path":"shot_1.png"}' },
            },
          ],
        },
        makeImgToolMsg(1),
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_img_2",
              type: "function",
              function: { name: "host_read_image", arguments: '{"path":"shot_2.png"}' },
            },
          ],
        },
        makeImgToolMsg(2),
      ];

      // Logical token & char measurement MUST NOT count 2.4 MB of base64 as 600K tokens
      const estTokens = estimateTokens(twoImagesHistory);
      const estChars = measureMessagesChars(twoImagesHistory);
      assert.ok(
        estTokens < 2_000,
        `expected <2,000 estimated tokens for 2 screenshots (not raw base64), got ${estTokens}`
      );
      assert.ok(
        estChars < 8_000 && estChars >= 2 * IMAGE_PART_ESTIMATED_CHARS,
        `expected logical chars between ${2 * IMAGE_PART_ESTIMATED_CHARS} and 8000, got ${estChars}`
      );

      // With <= DEFAULT_MAX_RECENT_FULL_IMAGES (2), nothing is mutated (prefix-cache safe)
      assert.equal(DEFAULT_MAX_RECENT_FULL_IMAGES, 2);
      const noStrip = stripOldImagePayloads(twoImagesHistory);
      assert.equal(noStrip.strippedCount, 0);
      assert.equal(noStrip.keptCount, 2);
      assert.equal(noStrip.messages[3], twoImagesHistory[3]);
      assert.equal(noStrip.messages[5], twoImagesHistory[5]);

      // Adding a 3rd and 4th screenshot strips the oldest 2 into compact text stubs
      const fourImagesHistory: AgentMessage[] = [
        ...twoImagesHistory,
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_img_3",
              type: "function",
              function: { name: "host_read_image", arguments: '{"path":"shot_3.png"}' },
            },
          ],
        },
        makeImgToolMsg(3),
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_img_4",
              type: "function",
              function: { name: "host_read_image", arguments: '{"path":"shot_4.png"}' },
            },
          ],
        },
        makeImgToolMsg(4),
      ];

      const rawBytesBefore = Buffer.byteLength(JSON.stringify(fourImagesHistory), "utf8");
      const stripped = stripOldImagePayloads(fourImagesHistory);
      const rawBytesAfter = Buffer.byteLength(JSON.stringify(stripped.messages), "utf8");

      assert.equal(stripped.strippedCount, 2);
      assert.equal(stripped.keptCount, 2);
      assert.ok(
        rawBytesAfter < rawBytesBefore * 0.6,
        `stripping 2 of 4 images must halve serialized payload (${rawBytesBefore} -> ${rawBytesAfter})`
      );

      const m1 = stripped.messages[3];
      const m2 = stripped.messages[5];
      const m3 = stripped.messages[7];
      const m4 = stripped.messages[9];
      assert.equal(m1.role === "tool" ? m1.contentParts : "bad", undefined);
      assert.equal(m2.role === "tool" ? m2.contentParts : "bad", undefined);
      assert.match(
        m1.role === "tool" ? m1.content : "",
        /\[image omitted from earlier turn:.*shot_1\.png/
      );
      assert.match(
        m2.role === "tool" ? m2.content : "",
        /\[image omitted from earlier turn:.*shot_2\.png/
      );
      assert.ok(
        m3.role === "tool" && Array.isArray(m3.contentParts),
        "3rd image stays full fidelity"
      );
      assert.ok(
        m4.role === "tool" && Array.isArray(m4.contentParts),
        "4th image stays full fidelity"
      );

      // Hysteresis batch mode (triggerAboveImages = 6, keep = 2):
      // 4 images stay append-only (0 mutations -> KV prefix cache preserved),
      // while 7 images batch-strip the oldest 5 down to 2 in a single sweep.
      assert.equal(DEFAULT_IMAGE_STRIP_TRIGGER, 6);
      const deferred = stripOldImagePayloads(fourImagesHistory, DEFAULT_MAX_RECENT_FULL_IMAGES, {
        triggerAboveImages: DEFAULT_IMAGE_STRIP_TRIGGER,
      });
      assert.equal(deferred.strippedCount, 0);
      assert.equal(deferred.keptCount, 4);

      const sevenImagesHistory: AgentMessage[] = [...fourImagesHistory];
      for (const idx of [5, 6, 7]) {
        sevenImagesHistory.push(
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: `call_img_${idx}`,
                type: "function",
                function: { name: "host_read_image", arguments: `{"path":"shot_${idx}.png"}` },
              },
            ],
          },
          makeImgToolMsg(idx)
        );
      }
      const batchSwept = stripOldImagePayloads(sevenImagesHistory, DEFAULT_MAX_RECENT_FULL_IMAGES, {
        triggerAboveImages: DEFAULT_IMAGE_STRIP_TRIGGER,
      });
      assert.equal(batchSwept.strippedCount, 5);
      assert.equal(batchSwept.keptCount, 2);

      // Persisting recovery state strips ALL base64 so warm-resume stays <= 256 KB
      const tmpCpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-recovery-"));
      try {
        const statePath = saveAgentRecoveryState(tmpCpDir, {
          schemaVersion: 1,
          taskId: "task-vision-rec",
          goal: "Visual criteria: check UI",
          scope: "HOST",
          hostAccess: true,
          visualVerificationRequired: true,
          worktreeRoot: tmpCpDir,
          progressFile: "progress.md",
          turn: 4,
          resumeGeneration: 0,
          consecutiveResumesWithoutProgress: 0,
          startedAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
          lastProgressTurn: 4,
          lastSnapshotHash: "abc",
          staleTurns: 0,
          nudgeSentForCurrentIdleWindow: false,
          hostMutatedPaths: [],
          hostMutationDigests: {},
          hostEvidence: [],
          inspectedImagePaths: ["C:\\shots\\shot_4.png"],
          hostActionSeq: 4,
          lastHostEditSeq: 1,
          lastImageInspectSeq: 4,
          recentActions: [],
          compactionRearmFloorChars: 0,
          compactions: 0,
          usage: {
            promptTokens: 1000,
            cachedTokens: 500,
            completionTokens: 200,
            reasoningTokens: 50,
            totalTokens: 1200,
            roundPromptTokens: [1000],
          },
          messages: fourImagesHistory,
        });
        const onDiskBytes = fs.statSync(statePath).size;
        assert.ok(
          onDiskBytes < MAX_RECOVERY_MESSAGES_BYTES,
          `recovery state must strip base64 and stay < 256 KB, got ${onDiskBytes} bytes`
        );
        const reloaded = loadAgentRecoveryState(tmpCpDir, "task-vision-rec");
        assert.ok(reloaded?.messages && reloaded.messages.length === fourImagesHistory.length);
        assert.deepEqual(reloaded.inspectedImagePaths, ["C:\\shots\\shot_4.png"]);
        assert.equal(reloaded.lastImageInspectSeq, 4);
      } finally {
        fs.rmSync(tmpCpDir, { recursive: true, force: true });
      }
    });
  });

  describe("4. Visual finish gate: accept, reject, stale-after-edit, and non-visual pass-through", () => {
    it("detects visual criteria declarations accurately without false positives on non-visual briefs", () => {
      assert.equal(
        detectVisualCriteriaInBrief("Visual criteria: button aligned and face visible").declared,
        true
      );
      assert.equal(
        detectVisualCriteriaInBrief("Capture and inspect the screenshot before finishing.")
          .declared,
        true
      );
      assert.equal(
        detectVisualCriteriaInBrief("Use host_read_image to verify render.").declared,
        true
      );
      assert.equal(detectVisualCriteriaInBrief("VISUAL_CRITERIA:\n- Panel closed").declared, true);

      assert.equal(
        detectVisualCriteriaInBrief("Edit alpha.txt, beta.json, and run unit tests.").declared,
        false
      );
      assert.equal(
        detectVisualCriteriaInBrief("Workspace C:\\repo build interactive candy brick feature.")
          .declared,
        false
      );
      assert.equal(isProgressBookkeepingPath("C:\\repo\\progress.md", "progress.md"), true);
      assert.equal(
        isProgressBookkeepingPath("C:\\repo\\docs\\progress-brick.md", "progress.md"),
        true
      );
      assert.equal(isProgressBookkeepingPath("C:\\repo\\index.html", "progress.md"), false);

      // Direct unit checks of evaluateVisualFinishGate
      const noInspect = evaluateVisualFinishGate({
        visualRequired: true,
        inspectedImagePaths: [],
        lastHostEditSeq: 2,
        lastImageInspectSeq: 0,
      });
      assert.equal(noInspect.ok, false);
      assert.match(noInspect.output || "", /VISUAL INSPECTION REQUIRED/);
      assert.match(noInspect.output || "", /host_read_image/);

      const staleInspect = evaluateVisualFinishGate({
        visualRequired: true,
        inspectedImagePaths: ["C:\\shot1.png"],
        lastHostEditSeq: 5,
        lastImageInspectSeq: 3,
        lastHostEditPath: "C:\\app\\index.html",
        lastInspectedImagePath: "C:\\shot1.png",
      });
      assert.equal(staleInspect.ok, false);
      assert.match(staleInspect.output || "", /VISUAL INSPECTION STALE/);
      assert.match(staleInspect.output || "", /index\.html/);
      assert.match(staleInspect.output || "", /host_read_image/);

      const freshInspect = evaluateVisualFinishGate({
        visualRequired: true,
        inspectedImagePaths: ["C:\\shot2.png"],
        lastHostEditSeq: 5,
        lastImageInspectSeq: 6,
      });
      assert.equal(freshInspect.ok, true);

      const nonVisual = evaluateVisualFinishGate({
        visualRequired: false,
        inspectedImagePaths: [],
        lastHostEditSeq: 5,
        lastImageInspectSeq: 0,
      });
      assert.equal(nonVisual.ok, true);
    });

    it("rejects finish before inspection and after a post-inspection edit, then accepts after re-inspection (allowing progress.md logging)", async () => {
      const prevHostSettings = getHostSettings();
      setHostSettings({ ...prevHostSettings, hostAccessEnabled: true });

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vision-gate-loop-"));
      const appFile = path.join(tmpDir, "index.html");
      const progressPath = path.join(tmpDir, "progress.md");
      const shot1 = path.join(tmpDir, "shot1.png");
      const shot2 = path.join(tmpDir, "shot2.png");
      fs.writeFileSync(appFile, "<html><body>v0</body></html>\n", "utf8");
      fs.writeFileSync(shot1, buildSyntheticPng(400, 300));
      fs.writeFileSync(shot2, buildSyntheticPng(400, 300));

      try {
        await withHostBridge(async (_port, hostToolExecutor) => {
          let turn = 0;
          const finishToolResponses: string[] = [];
          let sawImagePartsInModelReq = false;
          let sawHostReadImageSchema = false;

          const res = await runAgentLoop({
            worktreeRoot: tmpDir,
            hostWorkspaceRoot: tmpDir,
            taskGoal: `Workspace ${tmpDir}. Visual criteria: page renders cleanly with no overlap. Inspect screenshot before finish.`,
            scope: "HOST",
            hostAccess: true,
            evidenceRequired: true,
            hostToolExecutor,
            modelClient: async (req) => {
              turn += 1;
              if (turn === 1) {
                const names = req.tools.map((t) => t.function.name);
                sawHostReadImageSchema =
                  names.includes("host_read_image") &&
                  MINIMAL_HOST_AGENT_TOOL_NAMES.includes("host_read_image");
              }
              for (const m of req.messages) {
                if (m.role === "tool" && m.name === "finish") {
                  if (!finishToolResponses.includes(m.content)) {
                    finishToolResponses.push(m.content);
                  }
                }
                if (
                  m.role === "tool" &&
                  m.name === "host_read_image" &&
                  Array.isArray(m.contentParts) &&
                  m.contentParts.some((p) => p.type === "image_url")
                ) {
                  sawImagePartsInModelReq = true;
                }
              }

              // Turn 1: edit index.html
              if (turn === 1) {
                return {
                  content: "",
                  toolCalls: [
                    {
                      id: "t1_write",
                      name: "host_write_file",
                      rawArguments: JSON.stringify({ path: appFile, content: "<html>v1</html>" }),
                      arguments: { path: appFile, content: "<html>v1</html>" },
                    },
                  ],
                  usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
                };
              }
              // Turn 2: attempt finish WITHOUT inspecting screenshot -> MUST BE REJECTED
              if (turn === 2) {
                return {
                  content: "",
                  toolCalls: [
                    {
                      id: "t2_fin",
                      name: "finish",
                      rawArguments: JSON.stringify({ summary: "Edited index.html." }),
                      arguments: { summary: "Edited index.html." },
                    },
                  ],
                  usage: { promptTokens: 120, completionTokens: 20, totalTokens: 140 },
                };
              }
              // Turn 3: inspect shot1.png
              if (turn === 3) {
                return {
                  content: "",
                  toolCalls: [
                    {
                      id: "t3_img",
                      name: "host_read_image",
                      rawArguments: JSON.stringify({ path: shot1 }),
                      arguments: { path: shot1 },
                    },
                  ],
                  usage: { promptTokens: 400, completionTokens: 20, totalTokens: 420 },
                };
              }
              // Turn 4: edit index.html again AFTER inspecting shot1 -> invalidates inspection
              if (turn === 4) {
                return {
                  content: "",
                  toolCalls: [
                    {
                      id: "t4_edit",
                      name: "host_replace_string",
                      rawArguments: JSON.stringify({
                        path: appFile,
                        oldString: "v1",
                        newString: "v2",
                      }),
                      arguments: { path: appFile, oldString: "v1", newString: "v2" },
                    },
                  ],
                  usage: { promptTokens: 420, completionTokens: 20, totalTokens: 440 },
                };
              }
              // Turn 5: attempt finish WITHOUT re-inspecting -> MUST BE REJECTED (STALE)
              if (turn === 5) {
                return {
                  content: "",
                  toolCalls: [
                    {
                      id: "t5_fin",
                      name: "finish",
                      rawArguments: JSON.stringify({ summary: "Fixed index.html to v2." }),
                      arguments: { summary: "Fixed index.html to v2." },
                    },
                  ],
                  usage: { promptTokens: 450, completionTokens: 20, totalTokens: 470 },
                };
              }
              // Turn 6: re-inspect shot2.png AFTER latest edit
              if (turn === 6) {
                return {
                  content: "",
                  toolCalls: [
                    {
                      id: "t6_img",
                      name: "host_read_image",
                      rawArguments: JSON.stringify({ path: shot2 }),
                      arguments: { path: shot2 },
                    },
                  ],
                  usage: { promptTokens: 700, completionTokens: 20, totalTokens: 720 },
                };
              }
              // Turn 7: update progress.md after inspection (must NOT invalidate visual inspection)
              if (turn === 7) {
                return {
                  content: "",
                  toolCalls: [
                    {
                      id: "t7_prog",
                      name: "host_write_file",
                      rawArguments: JSON.stringify({
                        path: progressPath,
                        content: "# Progress\nInspected shot2.png: PASS\n",
                      }),
                      arguments: {
                        path: progressPath,
                        content: "# Progress\nInspected shot2.png: PASS\n",
                      },
                    },
                  ],
                  usage: { promptTokens: 720, completionTokens: 20, totalTokens: 740 },
                };
              }
              // Turn 8: finish -> MUST PASS
              return {
                content: "",
                toolCalls: [
                  {
                    id: "t8_fin",
                    name: "finish",
                    rawArguments: JSON.stringify({
                      summary: `Updated ${appFile} and verified ${shot2} visually.`,
                    }),
                    arguments: {
                      summary: `Updated ${appFile} and verified ${shot2} visually.`,
                    },
                  },
                ],
                usage: { promptTokens: 750, completionTokens: 20, totalTokens: 770 },
              };
            },
          });

          assert.equal(
            sawHostReadImageSchema,
            true,
            "HOST lane must expose host_read_image schema"
          );
          assert.equal(
            sawImagePartsInModelReq,
            true,
            "loop must retain image_url contentParts for model"
          );
          assert.equal(finishToolResponses.length, 2, "expected 2 finish rejections before pass");
          assert.match(finishToolResponses[0], /VISUAL INSPECTION REQUIRED/);
          assert.match(finishToolResponses[0], /host_read_image/);
          assert.match(finishToolResponses[1], /VISUAL INSPECTION STALE/);
          assert.match(finishToolResponses[1], /index\.html/);
          assert.equal(
            res.status,
            "finished",
            `expected finished, got ${res.status}: ${res.reason}`
          );
        });
      } finally {
        setHostSettings(prevHostSettings);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("leaves non-visual HOST tasks unaffected (finish passes without host_read_image)", async () => {
      const prevHostSettings = getHostSettings();
      setHostSettings({ ...prevHostSettings, hostAccessEnabled: true });
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "non-visual-host-"));
      const fileA = path.join(tmpDir, "alpha.txt");

      try {
        await withHostBridge(async (_port, hostToolExecutor) => {
          let turn = 0;
          const res = await runAgentLoop({
            worktreeRoot: tmpDir,
            hostWorkspaceRoot: tmpDir,
            taskGoal: `Workspace ${tmpDir}. Write alpha.txt with hello world and finish.`,
            scope: "HOST",
            hostAccess: true,
            evidenceRequired: true,
            hostToolExecutor,
            modelClient: async () => {
              turn += 1;
              if (turn === 1) {
                return {
                  content: "",
                  toolCalls: [
                    {
                      id: "w1",
                      name: "host_write_file",
                      rawArguments: JSON.stringify({ path: fileA, content: "hello world\n" }),
                      arguments: { path: fileA, content: "hello world\n" },
                    },
                  ],
                  usage: { promptTokens: 80, completionTokens: 15, totalTokens: 95 },
                };
              }
              return {
                content: "",
                toolCalls: [
                  {
                    id: "f1",
                    name: "finish",
                    rawArguments: JSON.stringify({ summary: `Wrote ${fileA}` }),
                    arguments: { summary: `Wrote ${fileA}` },
                  },
                ],
                usage: { promptTokens: 90, completionTokens: 15, totalTokens: 105 },
              };
            },
          });

          assert.equal(res.status, "finished");
          assert.equal(turn, 2);
        });
      } finally {
        setHostSettings(prevHostSettings);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it(
      "enforces explicit TaskManifest.visualVerificationRequired via OvernightSupervisor and catches post-inspection PowerShell file edits",
      { skip: process.platform !== "win32" ? "Windows PowerShell test" : false },
      async () => {
        const prevHostSettings = getHostSettings();
        const prevRunnerUrl = process.env.HOST_RUNNER_URL;
        const prevRunnerSecret = process.env.HOST_RUNNER_SHARED_SECRET;
        setHostSettings({ ...prevHostSettings, hostAccessEnabled: true });

        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sup-vision-gate-"));
        const workDir = path.join(tmpRoot, "app");
        const cpDir = path.join(tmpRoot, "checkpoints");
        const threadsDir = path.join(tmpRoot, "threads");
        fs.mkdirSync(workDir, { recursive: true });
        fs.mkdirSync(cpDir, { recursive: true });
        fs.mkdirSync(threadsDir, { recursive: true });

        const indexHtml = path.join(workDir, "index.html");
        const shotPath = path.join(workDir, "render.png");
        fs.writeFileSync(indexHtml, "<html><body>v1</body></html>\n", "utf8");
        fs.writeFileSync(shotPath, buildSyntheticPng(640, 480));

        await withHostBridge(async (port) => {
          process.env.HOST_RUNNER_URL = `http://127.0.0.1:${port}`;
          process.env.HOST_RUNNER_SHARED_SECRET = BRIDGE_SECRET;

          try {
            const taskId = "task-sup-visual-gate";
            const threadStore = new ThreadStore(threadsDir);
            const thread = threadStore.createThread({
              model: "swift-qwen4-35b-a3b-gsq-iq3_xxs",
              initialPrompt: `Workspace ${workDir} update render.`,
              taskId,
              scope: "HOST",
              hostAccess: true,
            });

            // Goal deliberately omits visual keywords to test TaskManifest.visualVerificationRequired
            const task: TaskManifest = {
              taskId,
              threadId: thread.id,
              goal: `Workspace ${workDir} update render.`,
              toolchain: "node:22",
              branchName: "feat/visual-gate",
              scope: "HOST",
              hostAccess: true,
              evidenceRequired: true,
              visualVerificationRequired: true,
              visualCriteria: ["Main canvas renders without blank boxes"],
              status: "active",
              milestones: [],
              currentMilestoneIndex: 0,
              checkpoints: [],
              ambiguityFlags: [],
              journal: [],
              startedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };

            const supervisor = new OvernightSupervisor({
              checkpointDirectory: cpDir,
              threadsDirectory: threadsDir,
            });

            let turn = 0;
            let sawStaleAfterPsEdit = false;

            const result = await supervisor.executeTaskWithRecovery(task, {
              repoRoot: tmpRoot,
              threadsDirectory: threadsDir,
              agentModelClient: async (req) => {
                turn += 1;
                if (
                  req.messages.some(
                    (m) =>
                      m.role === "tool" &&
                      m.name === "finish" &&
                      m.content.includes("VISUAL INSPECTION STALE")
                  )
                ) {
                  sawStaleAfterPsEdit = true;
                }

                // Turn 1: inspect render.png
                if (turn === 1) {
                  return {
                    content: "",
                    toolCalls: [
                      {
                        id: "s1_img",
                        name: "host_read_image",
                        rawArguments: JSON.stringify({ path: shotPath }),
                        arguments: { path: shotPath },
                      },
                    ],
                    usage: { promptTokens: 300, completionTokens: 15, totalTokens: 315 },
                  };
                }
                // Turn 2: edit index.html via PowerShell AFTER inspection
                if (turn === 2) {
                  const escaped = indexHtml.replace(/'/g, "''");
                  return {
                    content: "",
                    toolCalls: [
                      {
                        id: "s2_ps",
                        name: "host_run_powershell",
                        rawArguments: JSON.stringify({
                          command: `[IO.File]::WriteAllText('${escaped}', "<html><body>v2-updated</body></html>\`n", [Text.UTF8Encoding]::new($false))`,
                          cwd: workDir,
                        }),
                        arguments: {
                          command: `[IO.File]::WriteAllText('${escaped}', "<html><body>v2-updated</body></html>\`n", [Text.UTF8Encoding]::new($false))`,
                          cwd: workDir,
                        },
                      },
                    ],
                    usage: { promptTokens: 320, completionTokens: 20, totalTokens: 340 },
                  };
                }
                // Turn 3: attempt finish without re-inspecting -> rejected due to PS file edit
                if (turn === 3) {
                  return {
                    content: "",
                    toolCalls: [
                      {
                        id: "s3_fin",
                        name: "finish",
                        rawArguments: JSON.stringify({ summary: `Updated ${indexHtml}` }),
                        arguments: { summary: `Updated ${indexHtml}` },
                      },
                    ],
                    usage: { promptTokens: 340, completionTokens: 15, totalTokens: 355 },
                  };
                }
                // Turn 4: re-inspect render.png
                if (turn === 4) {
                  return {
                    content: "",
                    toolCalls: [
                      {
                        id: "s4_img",
                        name: "host_read_image",
                        rawArguments: JSON.stringify({ path: shotPath }),
                        arguments: { path: shotPath },
                      },
                    ],
                    usage: { promptTokens: 500, completionTokens: 15, totalTokens: 515 },
                  };
                }
                // Turn 5: finish -> passes
                return {
                  content: "",
                  toolCalls: [
                    {
                      id: "s5_fin",
                      name: "finish",
                      rawArguments: JSON.stringify({
                        summary: `Updated ${indexHtml} and re-inspected ${shotPath}.`,
                      }),
                      arguments: {
                        summary: `Updated ${indexHtml} and re-inspected ${shotPath}.`,
                      },
                    },
                  ],
                  usage: { promptTokens: 520, completionTokens: 15, totalTokens: 535 },
                };
              },
            });

            assert.equal(
              sawStaleAfterPsEdit,
              true,
              "PowerShell file edit after host_read_image must trigger VISUAL INSPECTION STALE"
            );
            assert.equal(result.status, "completed");
          } finally {
            if (prevRunnerUrl !== undefined) process.env.HOST_RUNNER_URL = prevRunnerUrl;
            else delete process.env.HOST_RUNNER_URL;
            if (prevRunnerSecret !== undefined)
              process.env.HOST_RUNNER_SHARED_SECRET = prevRunnerSecret;
            else delete process.env.HOST_RUNNER_SHARED_SECRET;
            setHostSettings(prevHostSettings);
            fs.rmSync(tmpRoot, { recursive: true, force: true });
          }
        });
      }
    );
  });

  describe("Rung 3: no_changes_needed bypass closure and gate ordering", () => {
    it("blocks no_changes_needed:true when visual criteria are declared and host edits occurred with no inspection", async () => {
      const res = await verifyAgentWork({
        repoRoot: os.tmpdir(),
        baseSha: "",
        scope: "HOST",
        hostAccess: true,
        visualVerificationRequired: true,
        evidenceRequired: true,
        noChangesNeeded: true,
        finalMessage: "No changes needed.",
        inspectedImagePaths: [],
        lastHostEditSeq: 1,
        lastImageInspectSeq: 0,
        lastHostEditPath: "C:\\work\\index.html",
      });
      assert.equal(res.ok, false);
      assert.match(res.output, /VISUAL INSPECTION REQUIRED/);
    });

    it("blocks no_changes_needed:true when host edits occurred after the last host_read_image inspection", async () => {
      const res = await verifyAgentWork({
        repoRoot: os.tmpdir(),
        baseSha: "",
        scope: "HOST",
        hostAccess: true,
        visualVerificationRequired: true,
        noChangesNeeded: true,
        finalMessage: "No changes needed.",
        inspectedImagePaths: ["C:\\work\\shot.png"],
        lastHostEditSeq: 5,
        lastImageInspectSeq: 2,
        lastHostEditPath: "C:\\work\\index.html",
        lastInspectedImagePath: "C:\\work\\shot.png",
      });
      assert.equal(res.ok, false);
      assert.match(res.output, /VISUAL INSPECTION STALE/);
    });

    it("allows no_changes_needed:true when visual criteria are declared and truly no host edits occurred", async () => {
      const res = await verifyAgentWork({
        repoRoot: os.tmpdir(),
        baseSha: "",
        scope: "HOST",
        hostAccess: true,
        visualVerificationRequired: true,
        evidenceRequired: true,
        noChangesNeeded: true,
        finalMessage: "No changes needed.",
        inspectedImagePaths: [],
        lastHostEditSeq: 0,
        lastImageInspectSeq: 0,
      });
      assert.equal(res.ok, true);
      assert.equal(res.noChangesNeeded, true);
    });

    it("blocks prose 'no changes needed' claim when host edits occurred after last inspection", async () => {
      const res = await verifyAgentWork({
        repoRoot: os.tmpdir(),
        baseSha: "",
        scope: "HOST",
        hostAccess: true,
        visualVerificationRequired: true,
        noChangesNeeded: false,
        finalMessage: "No changes are required; everything already looks good.",
        inspectedImagePaths: [],
        lastHostEditSeq: 2,
        lastImageInspectSeq: 0,
        lastHostEditPath: "C:\\work\\feature.js",
      });
      assert.equal(res.ok, false);
      assert.match(res.output, /VISUAL INSPECTION REQUIRED/);
    });

    it("evaluates visual gate before evidenceRequired so VISUAL INSPECTION REQUIRED is not masked", async () => {
      const missingVisual = await verifyAgentWork({
        repoRoot: os.tmpdir(),
        baseSha: "",
        scope: "HOST",
        hostAccess: true,
        visualVerificationRequired: true,
        evidenceRequired: true,
        hostEvidence: [],
        inspectedImagePaths: [],
        lastHostEditSeq: 0,
        lastImageInspectSeq: 0,
      });
      assert.equal(missingVisual.ok, false);
      assert.match(missingVisual.output, /VISUAL INSPECTION REQUIRED/);

      // Once visual inspection succeeds, evidenceRequired still enforces non-empty evidence.
      const afterInspectNoEvidence = await verifyAgentWork({
        repoRoot: os.tmpdir(),
        baseSha: "",
        scope: "HOST",
        hostAccess: true,
        visualVerificationRequired: true,
        evidenceRequired: true,
        hostEvidence: [],
        inspectedImagePaths: ["C:\\work\\preview.png"],
        lastHostEditSeq: 0,
        lastImageInspectSeq: 1,
        lastInspectedImagePath: "C:\\work\\preview.png",
      });
      assert.equal(afterInspectNoEvidence.ok, false);
      assert.match(afterInspectNoEvidence.output, /EVIDENCE REQUIRED/);
    });
  });
});
