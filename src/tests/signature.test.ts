import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { computeSignature, verifySignature } from "../signature";

// Made-up values: any secret and body work, the test only checks the HMAC.
const SECRET = "0123456789abcdef0123456789abcdef";
const BODY = '{"destination":"U00000000000000000000000000000000","events":[]}';

describe("computeSignature", () => {
  it("matches an independently computed HMAC-SHA256 digest", () => {
    const expected = createHmac("sha256", SECRET)
      .update(BODY, "utf8")
      .digest("base64");

    expect(computeSignature(SECRET, BODY)).toBe(expected);
  });
});

describe("verifySignature", () => {
  it("accepts the signature LINE would send", () => {
    expect(verifySignature(SECRET, BODY, computeSignature(SECRET, BODY))).toBe(
      true
    );
  });

  it("rejects a body that was modified in transit", () => {
    const signature = computeSignature(SECRET, BODY);
    const tampered = BODY.replace("events", "Events");

    expect(verifySignature(SECRET, tampered, signature)).toBe(false);
  });

  it("rejects a signature made with the wrong secret", () => {
    expect(
      verifySignature(SECRET, BODY, computeSignature("other-secret", BODY))
    ).toBe(false);
  });

  it("rejects missing and malformed signatures", () => {
    expect(verifySignature(SECRET, BODY, null)).toBe(false);
    expect(verifySignature(SECRET, BODY, undefined)).toBe(false);
    expect(verifySignature(SECRET, BODY, "")).toBe(false);
    expect(verifySignature(SECRET, BODY, "short")).toBe(false);
  });

  it("handles multi-byte bodies as UTF-8", () => {
    const body = '{"text":"สวัสดีครับ 🙏"}';
    expect(verifySignature(SECRET, body, computeSignature(SECRET, body))).toBe(
      true
    );
  });
});
