import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPiTools, OPPI_VENDOR_EXTENSION_PATH } from "../../host-bridge/harness/piTools";

test("vendored oppi.ts exists in host-bridge/harness/vendor/oppi.ts with license attribution", () => {
  assert.ok(fs.existsSync(OPPI_VENDOR_EXTENSION_PATH), "vendor/oppi.ts should exist");
  const src = fs.readFileSync(OPPI_VENDOR_EXTENSION_PATH, "utf8");
  assert.match(src, /License: MIT License/);
  assert.match(src, /export default function oppi/);
  assert.match(src, /Changed lines \(- old, \+ new\)/);
});

test("live Pi worker tool layer: host_edit returns oppi diff-after-edit and accepts oppi aliases", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oppi-live-edit-"));
  const targetFile = path.join(tmpDir, "sample.ts");
  try {
    const tools = createPiTools();
    const writeTool = tools.find((t) => t.name === "host_write")!;
    const editTool = tools.find((t) => t.name === "host_edit")!;
    const ctx = { runId: "run-oppi-1", threadId: "thread-oppi-1", worktreePath: tmpDir };

    const writeRes = await writeTool.execute(
      { file_path: targetFile, contents: "const greeting = 'hello';\nexport default greeting;\n" },
      ctx
    );
    assert.equal(writeRes.ok, true);
    const writeData = writeRes.data as { lines: number; bytes: number; summary: string };
    assert.equal(writeData.lines, 2);
    assert.match(writeData.summary, /Wrote .* \(2 lines,/);

    const editRes = await editTool.execute(
      {
        file_path: targetFile,
        old_string: "const greeting = 'hello';",
        new_string: "const greeting = 'hello oppi';",
      },
      ctx
    );
    assert.equal(editRes.ok, true);
    const editData = editRes.data as { replaced: boolean; diff: string; summary: string };
    assert.equal(editData.replaced, true);
    assert.match(editData.diff, /- const greeting = 'hello';/);
    assert.match(editData.diff, /\+ const greeting = 'hello oppi';/);
    assert.match(editData.summary, /Changed lines \(- old, \+ new\):/);
    assert.equal(
      fs.readFileSync(targetFile, "utf8"),
      "const greeting = 'hello oppi';\nexport default greeting;\n"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("host_edit preserves first-occurrence compatibility by default and enforces uniqueness when requireUnique is true", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oppi-uniq-compat-"));
  const targetFile = path.join(tmpDir, "dup.ts");
  fs.writeFileSync(targetFile, "const a = 1;\nconst b = 1;\n", "utf8");
  try {
    const tools = createPiTools();
    const editTool = tools.find((t) => t.name === "host_edit")!;
    const ctx = { runId: "run-oppi-2", threadId: "thread-oppi-2", worktreePath: tmpDir };

    const strictRes = await editTool.execute(
      { path: targetFile, oldText: "= 1;", newText: "= 2;", requireUnique: true },
      ctx
    );
    assert.equal(strictRes.ok, false);
    assert.match(strictRes.error ?? "", /matched more than once/);

    const compatRes = await editTool.execute(
      { path: targetFile, oldText: "= 1;", newText: "= 2;" },
      ctx
    );
    assert.equal(compatRes.ok, true);
    assert.equal(fs.readFileSync(targetFile, "utf8"), "const a = 2;\nconst b = 1;\n");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
