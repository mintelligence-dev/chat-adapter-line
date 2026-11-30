/**
 * `x-line-signature` verification.
 *
 * LINE signs the raw request body with HMAC-SHA256 keyed by the channel
 * secret and base64-encodes the digest. The body must be compared exactly as
 * received — parsing or re-serializing it breaks the signature.
 *
 * @see https://developers.line.biz/en/docs/messaging-api/verify-webhook-signature/
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** Header LINE puts the signature in. */
export const LINE_SIGNATURE_HEADER = "x-line-signature";

/** Compute the base64 HMAC-SHA256 digest LINE would send for `body`. */
export function computeSignature(channelSecret: string, body: string): string {
  return createHmac("sha256", channelSecret)
    .update(body, "utf8")
    .digest("base64");
}

/**
 * Constant-time comparison of a received signature against the expected one.
 *
 * @param channelSecret - Channel secret from the LINE Developers Console
 * @param body - Raw request body, exactly as received
 * @param signature - Value of the `x-line-signature` header
 * @returns True when the signature is valid
 */
export function verifySignature(
  channelSecret: string,
  body: string,
  signature: string | null | undefined
): boolean {
  if (!signature) {
    return false;
  }

  const expected = Buffer.from(computeSignature(channelSecret, body), "base64");
  const received = Buffer.from(signature, "base64");

  if (expected.length === 0 || expected.length !== received.length) {
    return false;
  }

  return timingSafeEqual(expected, received);
}
