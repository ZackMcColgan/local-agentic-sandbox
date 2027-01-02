import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { GET, POST } from "../app/api/files/route";

describe("POST/GET /api/files 50 MB upload limit and image MIME support", () => {
  it("POST /api/files rejects files over 50 MiB with a friendly 413 JSON error", async () => {
    const prevToken = process.env.OPERATOR_API_TOKEN;
    delete process.env.OPERATOR_API_TOKEN;
    try {
      const oversizedFile = new File(["x"], "huge-photo.jpg", { type: "image/jpeg" });
      Object.defineProperty(oversizedFile, "size", { value: 50 * 1024 * 1024 + 1 });

      const fakeReq = {
        headers: new Headers({ "content-type": "multipart/form-data; boundary=---test" }),
        formData: async () => ({
          get: (key: string) => (key === "file" ? oversizedFile : null),
        }),
      } as unknown as NextRequest;

      const res = await POST(fakeReq);
      assert.equal(res.status, 413);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, "File exceeds 50 MB upload limit. Please try a smaller file.");
    } finally {
      if (prevToken === undefined) delete process.env.OPERATOR_API_TOKEN;
      else process.env.OPERATOR_API_TOKEN = prevToken;
    }
  });

  it("POST /api/files accepts uploads up to 50 MiB and GET /api/files serves uploaded raster images with proper MIME types", async () => {
    const prevToken = process.env.OPERATOR_API_TOKEN;
    const prevWorkspace = process.env.WORKSPACE_DIR;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "files-upload-img-"));
    delete process.env.OPERATOR_API_TOKEN;
    process.env.WORKSPACE_DIR = tmpDir;

    const cases: Array<{ name: string; uploadMime: string; expectedMime: string }> = [
      { name: "photo.png", uploadMime: "image/png", expectedMime: "image/png" },
      { name: "camera.jpg", uploadMime: "image/jpeg", expectedMime: "image/jpeg" },
      { name: "portrait.jpeg", uploadMime: "image/jpeg", expectedMime: "image/jpeg" },
      { name: "sticker.webp", uploadMime: "image/webp", expectedMime: "image/webp" },
      { name: "anim.gif", uploadMime: "image/gif", expectedMime: "image/gif" },
    ];

    try {
      for (const tc of cases) {
        const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const form = new FormData();
        form.append("file", new File([payload], tc.name, { type: tc.uploadMime }));

        const postReq = new NextRequest("http://localhost:3000/api/files", {
          method: "POST",
          body: form,
        });
        const postRes = await POST(postReq);
        assert.equal(postRes.status, 201, `Expected 201 for ${tc.name}`);
        const uploaded = (await postRes.json()) as { ok: boolean; path: string };
        assert.equal(uploaded.ok, true);
        assert.ok(uploaded.path.startsWith("uploads/"));

        const getReq = new NextRequest(
          `http://localhost:3000/api/files?path=${encodeURIComponent(uploaded.path)}`
        );
        const getRes = await GET(getReq);
        assert.equal(getRes.status, 200, `Expected 200 for GET ${tc.name}`);
        assert.equal(getRes.headers.get("content-type"), tc.expectedMime);
      }

      // Security confinement remains enforced for image extensions
      const traversalReq = new NextRequest("http://localhost:3000/api/files?path=../../secret.png");
      const traversalRes = await GET(traversalReq);
      assert.equal(traversalRes.status, 403);
    } finally {
      if (prevToken === undefined) delete process.env.OPERATOR_API_TOKEN;
      else process.env.OPERATOR_API_TOKEN = prevToken;
      if (prevWorkspace === undefined) delete process.env.WORKSPACE_DIR;
      else process.env.WORKSPACE_DIR = prevWorkspace;
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Ignore Windows SQLite file lock on tmpDir/.agent/runs.db during teardown
      }
    }
  });

  it("kind-gateway nginx.conf and k8s ingress allow 50m request bodies", () => {
    const repoRoot = path.resolve(process.cwd(), "..");
    const nginxConf = fs.readFileSync(
      path.join(repoRoot, "scripts", "kind-gateway", "nginx.conf"),
      "utf8"
    );
    assert.match(nginxConf, /client_max_body_size\s+50m;/);

    const ingressYaml = fs.readFileSync(
      path.join(repoRoot, "deploy", "k8s", "ingress.yaml"),
      "utf8"
    );
    assert.match(ingressYaml, /proxy-body-size:\s*"50m"/);
  });
});
