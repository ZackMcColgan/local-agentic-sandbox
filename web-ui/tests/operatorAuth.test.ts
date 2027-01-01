import test from "node:test";
import assert from "node:assert/strict";
import { verifyOperatorAuth } from "../lib/operatorAuth";
import { issueLocalUiSessionToken, LOCAL_UI_SESSION_HEADER_NAME } from "../lib/localUiAuth";

test("verifyOperatorAuth allows requests when OPERATOR_API_TOKEN is unset", () => {
  const prev = process.env.OPERATOR_API_TOKEN;
  delete process.env.OPERATOR_API_TOKEN;
  try {
    const req = new Request("http://localhost:3000/api/host/approvals", { method: "POST" });
    assert.deepEqual(verifyOperatorAuth(req), { ok: true });
  } finally {
    if (prev !== undefined) process.env.OPERATOR_API_TOKEN = prev;
  }
});

test("verifyOperatorAuth rejects missing or wrong token with 401 when OPERATOR_API_TOKEN is set", () => {
  const prev = process.env.OPERATOR_API_TOKEN;
  process.env.OPERATOR_API_TOKEN = "super-secret-operator-token-2026";
  try {
    const missing = verifyOperatorAuth(
      new Request("http://localhost:3000/api/host/approvals", { method: "POST" })
    );
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.status, 401);

    const wrong = verifyOperatorAuth(
      new Request("http://localhost:3000/api/host/approvals", {
        method: "POST",
        headers: { "X-Operator-Token": "wrong-token" },
      })
    );
    assert.equal(wrong.ok, false);
    if (!wrong.ok) assert.equal(wrong.status, 401);
  } finally {
    if (prev === undefined) delete process.env.OPERATOR_API_TOKEN;
    else process.env.OPERATOR_API_TOKEN = prev;
  }
});

test("verifyOperatorAuth accepts matching X-Operator-Token and Authorization Bearer", () => {
  const prev = process.env.OPERATOR_API_TOKEN;
  process.env.OPERATOR_API_TOKEN = "super-secret-operator-token-2026";
  try {
    const byHeader = verifyOperatorAuth(
      new Request("http://localhost:3000/api/host/approvals", {
        method: "POST",
        headers: { "X-Operator-Token": "super-secret-operator-token-2026" },
      })
    );
    assert.deepEqual(byHeader, { ok: true });

    const byBearer = verifyOperatorAuth(
      new Request("http://localhost:3000/api/host/approvals", {
        method: "POST",
        headers: { Authorization: "Bearer super-secret-operator-token-2026" },
      })
    );
    assert.deepEqual(byBearer, { ok: true });
  } finally {
    if (prev === undefined) delete process.env.OPERATOR_API_TOKEN;
    else process.env.OPERATOR_API_TOKEN = prev;
  }
});

test("verifyOperatorAuth fails closed even with a valid local UI session when OPERATOR_API_TOKEN is set", () => {
  const prev = process.env.OPERATOR_API_TOKEN;
  process.env.OPERATOR_API_TOKEN = "super-secret-operator-token-2026";
  try {
    const issued = issueLocalUiSessionToken();
    const res = verifyOperatorAuth(
      new Request("http://localhost:3000/api/host/approvals", {
        method: "POST",
        headers: {
          host: "localhost:3000",
          [LOCAL_UI_SESSION_HEADER_NAME]: issued.token,
        },
      })
    );
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.status, 401);
  } finally {
    if (prev === undefined) delete process.env.OPERATOR_API_TOKEN;
    else process.env.OPERATOR_API_TOKEN = prev;
  }
});
