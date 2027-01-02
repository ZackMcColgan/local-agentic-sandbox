import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { POST } from "../app/api/files/route";

test("POST /api/files rejects missing or wrong token with 401 when OPERATOR_API_TOKEN is set", async () => {
  const prevToken = process.env.OPERATOR_API_TOKEN;
  process.env.OPERATOR_API_TOKEN = "files-upload-secret-token";
  try {
    const form = new FormData();
    form.append("file", new File(["hello"], "note.txt", { type: "text/plain" }));

    const unauthReq = new NextRequest("http://localhost:3000/api/files", {
      method: "POST",
      body: form,
    });
    const unauthRes = await POST(unauthReq);
    assert.equal(unauthRes.status, 401);

    const form2 = new FormData();
    form2.append("file", new File(["hello"], "note.txt", { type: "text/plain" }));
    const wrongReq = new NextRequest("http://localhost:3000/api/files", {
      method: "POST",
      headers: { "X-Operator-Token": "wrong-token" },
      body: form2,
    });
    const wrongRes = await POST(wrongReq);
    assert.equal(wrongRes.status, 401);
  } finally {
    if (prevToken === undefined) delete process.env.OPERATOR_API_TOKEN;
    else process.env.OPERATOR_API_TOKEN = prevToken;
  }
});

test("POST /api/files accepts matching X-Operator-Token and stores upload inside workspace/uploads", async () => {
  const prevToken = process.env.OPERATOR_API_TOKEN;
  const prevWorkspace = process.env.WORKSPACE_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "files-upload-auth-"));
  process.env.OPERATOR_API_TOKEN = "files-upload-secret-token";
  process.env.WORKSPACE_DIR = tmpDir;
  try {
    const form = new FormData();
    form.append("file", new File(["hello world"], "report.txt", { type: "text/plain" }));

    const req = new NextRequest("http://localhost:3000/api/files", {
      method: "POST",
      headers: { "X-Operator-Token": "files-upload-secret-token" },
      body: form,
    });
    const res = await POST(req);
    assert.equal(res.status, 201);
    const json = (await res.json()) as { ok: boolean; name: string; path: string; size: number };
    assert.equal(json.ok, true);
    assert.equal(json.name, "report.txt");
    assert.equal(json.size, 11);
    assert.ok(json.path.startsWith("uploads/"));
    assert.equal(fs.readFileSync(path.join(tmpDir, json.path), "utf8"), "hello world");
  } finally {
    if (prevToken === undefined) delete process.env.OPERATOR_API_TOKEN;
    else process.env.OPERATOR_API_TOKEN = prevToken;
    if (prevWorkspace === undefined) delete process.env.WORKSPACE_DIR;
    else process.env.WORKSPACE_DIR = prevWorkspace;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
