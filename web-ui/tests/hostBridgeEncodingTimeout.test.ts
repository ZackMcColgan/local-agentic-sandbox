import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHostServer } from "../../host-bridge/server";
import { stripNulAndSanitizeUtf8 } from "../../host-bridge/powershellRunner";
import { executeAgentHostTool, executeAgentToolAsync, sanitizeUtf8Text } from "../lib/agent/tools";
import { runGateInChild, withVerificationLock } from "../lib/agent/verifier";

const SECRET = "test-secret-key-with-at-least-32-chars-0123456789";

function postExecute(
  port: number,
  tool: string,
  args: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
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
          "X-Host-Runner-Secret": SECRET,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk.toString("utf8");
        });
        res.on("end", () => {
          try {
            resolve({
              status: res.statusCode ?? 0,
              body: JSON.parse(data) as Record<string, unknown>,
            });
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

async function withBridgeServer(fn: (port: number) => Promise<void>): Promise<void> {
  const { server } = createHostServer({ port: 0, sharedSecret: SECRET, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    await fn(address.port);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("host-bridge encoding, timeout returns, and verifier bounds", () => {
  it("sanitizes NUL bytes and unpaired UTF-16 surrogates", () => {
    const dirty = `ok\0bad\uD800tail\uDC00end`;
    assert.equal(stripNulAndSanitizeUtf8(dirty), "okbad\uFFFDtail\uFFFDend");
    assert.equal(sanitizeUtf8Text(dirty), "okbad\uFFFDtail\uFFFDend");
    const validEmoji = "unicorn \u{1F984} \u2014 \u2192";
    assert.equal(stripNulAndSanitizeUtf8(validEmoji), validEmoji);
    assert.equal(sanitizeUtf8Text(validEmoji), validEmoji);
  });

  it("writes BOM-free UTF-8, strips BOM on read, and rejects binary NUL files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-enc-"));
    try {
      await withBridgeServer(async (port) => {
        const textPath = path.join(tmpDir, "notes.txt");
        const content = "\uFEFFAGENTS.md \u2014 arrow \u2192 \u{1F984}\nline2";
        const writeRes = await postExecute(port, "host_write_file", {
          path: textPath,
          content,
        });
        assert.equal(writeRes.status, 200);
        assert.equal(writeRes.body.success, true);

        const rawBytes = fs.readFileSync(textPath);
        assert.notEqual(rawBytes[0], 0xef, "host_write_file must not emit UTF-8 BOM");

        // Write a BOM-prefixed file externally and confirm host_read_file strips BOM.
        const bomPath = path.join(tmpDir, "bom.txt");
        fs.writeFileSync(
          bomPath,
          Buffer.concat([
            Buffer.from([0xef, 0xbb, 0xbf]),
            Buffer.from("hello \u2014 world", "utf8"),
          ])
        );
        const readRes = await postExecute(port, "host_read_file", { path: bomPath });
        assert.equal(readRes.status, 200);
        assert.equal(readRes.body.success, true);
        assert.equal(String(readRes.body.content), "1 | hello \u2014 world");

        // Binary NUL file must be rejected cleanly.
        const binPath = path.join(tmpDir, "blob.bin");
        fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
        const binRes = await postExecute(port, "host_read_file", { path: binPath });
        assert.equal(binRes.status, 200);
        assert.equal(binRes.body.success, false);
        assert.match(String(binRes.body.error), /binary/i);
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it(
    "handles UTF-8 em-dash, arrow, emoji, invalid bytes, and NUL in host_run_powershell",
    {
      skip: process.platform !== "win32" ? "Windows PowerShell test" : false,
    },
    async () => {
      await withBridgeServer(async (port) => {
        const cmd = [
          "$bytes = [byte[]](0x61, 0x00, 0xE2, 0x80, 0x94, 0x20, 0xE2, 0x86, 0x92, 0x20, 0xF0, 0x9F, 0xA6, 0x84, 0xFF, 0x0A)",
          "$s = [System.Console]::OpenStandardOutput()",
          "$s.Write($bytes, 0, $bytes.Length)",
          "$s.Flush()",
        ].join("; ");
        const res = await postExecute(port, "host_run_powershell", {
          command: cmd,
          timeoutSeconds: 15,
        });
        assert.equal(res.status, 200);
        assert.equal(res.body.success, true);
        const output = String(res.body.output || "");
        assert.ok(!output.includes("\0"), "output must not contain NUL bytes");
        assert.ok(output.includes("\u2014"), "output must preserve UTF-8 em-dash");
        assert.ok(output.includes("\u2192"), "output must preserve UTF-8 arrow");
        assert.ok(output.includes("\u{1F984}"), "output must preserve UTF-8 emoji");
        assert.ok(output.includes("\uFFFD"), "invalid raw byte must decode as U+FFFD");

        // Check Python UTF-8 env wiring if python is available.
        const pyRes = await postExecute(port, "host_run_powershell", {
          command:
            'if (Get-Command python -ErrorAction SilentlyContinue) { python -c "print(\'PY_\u2014_\u2192_\u{1F984}\')" } else { Write-Output "PY_SKIP" }',
          timeoutSeconds: 15,
        });
        assert.equal(pyRes.status, 200);
        assert.equal(pyRes.body.success, true);
        const pyOut = String(pyRes.body.output || "");
        assert.ok(
          pyOut.includes("PY_SKIP") || (pyOut.includes("\u2014") && pyOut.includes("\u{1F984}")),
          `expected clean UTF-8 Python output, got: ${pyOut}`
        );
      });
    }
  );

  it(
    "terminates timed-out PowerShell commands promptly and returns partial output",
    {
      skip: process.platform !== "win32" ? "Windows PowerShell test" : false,
    },
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-timeout-"));
      try {
        await withBridgeServer(async (port) => {
          const start = Date.now();
          // Print STEP_1_DONE, launch a child holding stdout open, then sleep past timeout.
          const cmd = [
            'Write-Output "STEP_1_DONE"',
            "[Console]::Out.Flush()",
            'Start-Process -FilePath "node" -ArgumentList "-e","setTimeout(()=>{},60000)" -NoNewWindow | Out-Null',
            "Start-Sleep -Seconds 60",
          ].join("; ");
          const res = await postExecute(port, "host_run_powershell", {
            command: cmd,
            cwd: tmpDir,
            timeoutSeconds: 2,
          });
          const elapsedMs = Date.now() - start;
          assert.equal(res.status, 200);
          assert.equal(res.body.success, false);
          assert.equal(res.body.timedOut, true);
          assert.equal(res.body.timeoutSeconds, 2);
          assert.match(String(res.body.error || ""), /timed out/i);
          assert.ok(
            String(res.body.output || "").includes("STEP_1_DONE"),
            `expected partial output STEP_1_DONE, got: ${res.body.output}`
          );
          assert.ok(elapsedMs < 10_000, `expected timeout return < 10s, took ${elapsedMs}ms`);
        });
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  );

  it("formats timedOut host tool results with explicit header and sanitizes UTF-8", async () => {
    const formatted = await executeAgentHostTool(
      {
        id: "call-1",
        name: "host_run_powershell",
        rawArguments: JSON.stringify({ command: "verify", timeoutSeconds: 5 }),
        arguments: { command: "verify", timeoutSeconds: 5 },
      },
      {
        hostToolsEnabled: true,
        hostToolExecutor: async () => ({
          success: false,
          timedOut: true,
          timeoutSeconds: 5,
          exitCode: -1,
          output: "CASE_1_PASS\0bad\uD800",
          error: "Command timed out after 5s (process tree terminated).",
        }),
      }
    );
    assert.equal(formatted.ok, false);
    assert.equal(formatted.blocked, false);
    assert.ok(
      formatted.output.startsWith("TIMEOUT after 5s (command terminated; partial output below)."),
      `unexpected timeout format: ${formatted.output}`
    );
    assert.ok(formatted.output.includes("CASE_1_PASS"));
    assert.ok(!formatted.output.includes("\0"));
    assert.ok(formatted.output.includes("\uFFFD"));
  });

  it("runs async container run_command with timeout teardown and partial output", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-cmd-timeout-"));
    try {
      const start = Date.now();
      const res = await executeAgentToolAsync(
        tmpDir,
        {
          id: "cmd-1",
          name: "run_command",
          rawArguments: JSON.stringify({
            command: `node -e "console.log('PARTIAL_OK'); setTimeout(()=>{}, 30000);"`,
          }),
          arguments: {
            command: `node -e "console.log('PARTIAL_OK'); setTimeout(()=>{}, 30000);"`,
          },
        },
        { timeoutMs: 800 }
      );
      const elapsedMs = Date.now() - start;
      assert.equal(res.ok, false);
      assert.ok(
        res.output.startsWith("TIMEOUT after 1s (command terminated; partial output below).")
      );
      assert.ok(res.output.includes("PARTIAL_OK"));
      assert.ok(elapsedMs < 8_000, `expected async command timeout < 8s, took ${elapsedMs}ms`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("bounds runGateInChild on timeout without deadlocking verification lock", async () => {
    const start = Date.now();
    const outcome = await withVerificationLock(() =>
      runGateInChild({
        changedFiles: ["web-ui/lib/agent/verifier.ts"],
        timeoutMs: 800,
        childCommand: {
          command: process.execPath,
          args: ["-e", "console.log('GATE_PROGRESS_1'); setTimeout(()=>{}, 30000);"],
          shell: false,
        },
      })
    );
    const elapsedMs = Date.now() - start;
    assert.equal(outcome.status, "failed");
    assert.match(String(outcome.error || ""), /timed out/i);
    assert.ok(String(outcome.output || "").includes("GATE_PROGRESS_1"));
    assert.ok(elapsedMs < 8_000, `expected verifier timeout < 8s, took ${elapsedMs}ms`);

    // Verification lock must be released for subsequent callers.
    const nextVal = await withVerificationLock(async () => "lock-free");
    assert.equal(nextVal, "lock-free");
  });
});
