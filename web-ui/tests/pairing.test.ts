import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PAIRING_TOKEN_TTL_MS,
  buildPairingQrValue,
  createPairingToken,
  derivePairingSecret,
  verifyPairingToken,
} from "../lib/pairing";

const SECRET = derivePairingSecret("test-master-secret");

describe("pairing — QR pairing token HMAC", () => {
  it("mints a token shaped payload.issuedAt.signature", () => {
    const { token, payload, issuedAt, expiresAt } = createPairingToken(
      "device-abc",
      1_000_000,
      SECRET
    );
    assert.equal(payload, "device-abc");
    assert.equal(issuedAt, 1_000_000);
    assert.equal(expiresAt, issuedAt + PAIRING_TOKEN_TTL_MS);
    const parts = token.split(".");
    assert.equal(parts.length, 3);
    assert.equal(parts[0], "device-abc");
    assert.match(parts[2], /^[a-f0-9]{32}$/);
  });

  it("round-trips minted tokens with the same secret", () => {
    const { token } = createPairingToken("device-xyz", 5_000, SECRET);
    const verified = verifyPairingToken(token, 5_000 + 1_000, SECRET);
    assert.deepEqual(verified, {
      ok: true,
      payload: "device-xyz",
      issuedAt: 5_000,
      expiresAt: 5_000 + PAIRING_TOKEN_TTL_MS,
    });
  });

  it("rejects expired and skewed-future tokens", () => {
    const { token } = createPairingToken("device-abc", 10_000, SECRET);
    assert.equal(verifyPairingToken(token, 10_000 + PAIRING_TOKEN_TTL_MS + 1, SECRET).ok, false);
    assert.equal(
      (verifyPairingToken(token, 10_000 + PAIRING_TOKEN_TTL_MS + 1, SECRET) as { reason: string })
        .reason,
      "expired"
    );
    assert.equal(
      (verifyPairingToken(token, 10_000 + PAIRING_TOKEN_TTL_MS * 2, SECRET) as { reason: string })
        .reason,
      "expired"
    );

    // Issued beyond the clock-skew allowance in the future => expired.
    const future = createPairingToken("device-future", 500_040_000, SECRET);
    assert.equal(
      (verifyPairingToken(future.token, 500_000_000, SECRET) as { reason: string }).reason,
      "expired"
    );
    // Within skew allowance => accepted.
    assert.equal(verifyPairingToken(future.token, 500_020_000, SECRET).ok, true);
  });

  it("rejects tampered signatures and wrong secrets", () => {
    const { token } = createPairingToken("device-abc", 10_000, SECRET);
    const [payload, issuedAt, sig] = token.split(".");
    const tampered = `${payload}.${issuedAt}.${sig.slice(0, -1)}${sig.at(-1) === "a" ? "b" : "a"}`;
    const result = verifyPairingToken(tampered, 10_000, SECRET);
    assert.equal(result.ok, false);
    assert.equal((result as { reason: string }).reason, "signature");

    const other = derivePairingSecret("a-different-master");
    assert.equal(
      (verifyPairingToken(token, 10_000, other) as { reason: string }).reason,
      "signature"
    );
  });

  it("fails closed on missing and malformed input", () => {
    assert.equal(verifyPairingToken(null, 10_000, SECRET).ok, false);
    assert.equal(
      (verifyPairingToken(undefined, 10_000, SECRET) as { reason: string }).reason,
      "missing"
    );
    assert.equal(
      (verifyPairingToken("nope", 10_000, SECRET) as { reason: string }).reason,
      "malformed"
    );
    assert.equal(
      (verifyPairingToken("payload.10000", 10_000, SECRET) as { reason: string }).reason,
      "malformed"
    );
    assert.equal(
      (verifyPairingToken("payload.abc.zzzz", 10_000, SECRET) as { reason: string }).reason,
      "malformed"
    );
  });

  it("derives deterministic secrets across calls", () => {
    assert.deepEqual(derivePairingSecret("m"), derivePairingSecret("m"));
    assert.notDeepEqual(derivePairingSecret("m"), derivePairingSecret("n"));
  });

  it("builds the QR payload string", () => {
    const { token } = createPairingToken("device-qr", 1, SECRET);
    assert.equal(buildPairingQrValue(token), `pairing:${token}`);
  });

  it("round-trips with the process fallback secret when no env secret is set", () => {
    const prevPairing = process.env.WEB_UI_PAIRING_SECRET;
    const prevSession = process.env.WEB_UI_SESSION_SECRET;
    delete process.env.WEB_UI_PAIRING_SECRET;
    delete process.env.WEB_UI_SESSION_SECRET;
    try {
      const { token } = createPairingToken("device-fallback", 10_000);
      assert.equal(verifyPairingToken(token, 11_000).ok, true);
    } finally {
      if (prevPairing === undefined) delete process.env.WEB_UI_PAIRING_SECRET;
      else process.env.WEB_UI_PAIRING_SECRET = prevPairing;
      if (prevSession === undefined) delete process.env.WEB_UI_SESSION_SECRET;
      else process.env.WEB_UI_SESSION_SECRET = prevSession;
    }
  });

  it("uses the configured env secret when set", () => {
    const prev = process.env.WEB_UI_PAIRING_SECRET;
    process.env.WEB_UI_PAIRING_SECRET = "env-secret";
    try {
      const { token } = createPairingToken("device-env");
      const verified = verifyPairingToken(token);
      assert.equal(verified.ok, true);
      assert.equal((verified as { payload: string }).payload, "device-env");
    } finally {
      if (prev === undefined) delete process.env.WEB_UI_PAIRING_SECRET;
      else process.env.WEB_UI_PAIRING_SECRET = prev;
    }
  });
});
