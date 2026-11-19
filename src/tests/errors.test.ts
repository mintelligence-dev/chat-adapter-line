import {
  AdapterError,
  AdapterRateLimitError,
  NetworkError,
} from "@chat-adapter/shared";
import { describe, expect, it } from "vitest";
import {
  INVALID_REPLY_TOKEN_MESSAGE,
  isInvalidReplyToken,
  isRateLimited,
  isRetryableLineError,
  isRetryKeyAccepted,
  LineApiError,
  LineRateLimitError,
} from "../errors";

const PUSH_PATH = "/v2/bot/message/push";
const RATE_LIMIT_MESSAGE =
  "The API rate limit has been exceeded. Try again later.";
const MONTHLY_LIMIT_MESSAGE = "You have reached your monthly limit.";

const rateLimitBody = (message = RATE_LIMIT_MESSAGE): string =>
  JSON.stringify({ message });

describe("LineRateLimitError", () => {
  it("is the shared AdapterRateLimitError and carries LINE's details", () => {
    const error = new LineRateLimitError(
      PUSH_PATH,
      rateLimitBody(),
      new Headers({ "retry-after": "7", "x-line-request-id": "req-429" })
    );

    expect(error).toBeInstanceOf(LineRateLimitError);
    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(AdapterError);
    expect(error).not.toBeInstanceOf(LineApiError);
    expect(error).toMatchObject({
      acceptedRequestId: undefined,
      adapter: "line",
      code: "RATE_LIMITED",
      details: [],
      name: "LineRateLimitError",
      path: PUSH_PATH,
      providerMessage: RATE_LIMIT_MESSAGE,
      raw: { message: RATE_LIMIT_MESSAGE },
      requestId: "req-429",
      retryAfter: 7,
      status: 429,
    });
  });

  it("keeps LineApiError's message, not the generic shared one", () => {
    const body = JSON.stringify({
      details: [{ message: "too many", property: "messages" }],
      message: RATE_LIMIT_MESSAGE,
    });
    const error = new LineRateLimitError(PUSH_PATH, body);

    expect(error.message).toBe(
      `${PUSH_PATH} failed: 429 ${RATE_LIMIT_MESSAGE} (messages: too many)`
    );
    expect(error.message).toBe(new LineApiError(429, PUSH_PATH, body).message);
    expect(String(error.stack)).toContain(
      `LineRateLimitError: ${PUSH_PATH} failed: 429`
    );
  });

  it("tells the monthly quota apart through providerMessage", () => {
    const error = new LineRateLimitError(
      PUSH_PATH,
      rateLimitBody(MONTHLY_LIMIT_MESSAGE)
    );

    expect(error.providerMessage).toBe(MONTHLY_LIMIT_MESSAGE);
    expect(isRateLimited(error)).toBe(true);
  });

  it.each([
    ["0", 0],
    [" 30 ", 30],
    ["soon", undefined],
    ["-1", undefined],
    ["1.5", undefined],
  ])("reads Retry-After %j as %j seconds", (value, expected) => {
    const error = new LineRateLimitError(
      PUSH_PATH,
      rateLimitBody(),
      new Headers({ "retry-after": value })
    );
    expect(error.retryAfter).toBe(expected);
  });

  it("has no retryAfter when LINE sends no Retry-After, as documented", () => {
    const error = new LineRateLimitError(
      PUSH_PATH,
      rateLimitBody(),
      new Headers({ "x-line-request-id": "req-429" })
    );

    expect(error.retryAfter).toBeUndefined();
    expect(error.requestId).toBe("req-429");
  });

  it("keeps a body that is not JSON as text", () => {
    const error = new LineRateLimitError(PUSH_PATH, "<html>Slow down</html>");

    expect(error.raw).toBe("<html>Slow down</html>");
    expect(error.providerMessage).toBeUndefined();
    expect(error.message).toBe(
      `${PUSH_PATH} failed: 429 <html>Slow down</html>`
    );
  });

  it("names the status when the body is empty", () => {
    const error = new LineRateLimitError(PUSH_PATH, "");

    expect(error.raw).toBeNull();
    expect(error.message).toBe(`${PUSH_PATH} failed: 429 status 429`);
  });
});

describe("LineApiError", () => {
  it("drops fields of the wrong type instead of failing", () => {
    const body = JSON.stringify({
      details: "messages[0]",
      message: 400,
      sentMessages: { id: "1" },
    });
    const error = new LineApiError(409, PUSH_PATH, body);

    expect(error).toMatchObject({
      code: "CONFLICT",
      details: [],
      providerMessage: undefined,
      sentMessages: undefined,
      status: 409,
    });
    expect(error.message).toBe(`${PUSH_PATH} failed: 409 ${body}`);
  });

  it("skips detail entries that are not objects", () => {
    const error = new LineApiError(
      400,
      PUSH_PATH,
      JSON.stringify({
        details: [null, "text", { message: "required", property: "to" }],
        message: "The request body has 1 error(s)",
      })
    );

    expect(error.details).toEqual([{ message: "required", property: "to" }]);
    expect(error.message).toBe(
      `${PUSH_PATH} failed: 400 The request body has 1 error(s) (to: required)`
    );
  });
});

describe("isRateLimited", () => {
  it.each([
    ["a LineRateLimitError", new LineRateLimitError(PUSH_PATH, ""), true],
    [
      "an AdapterRateLimitError raised for LINE",
      new AdapterRateLimitError("line", 3),
      true,
    ],
    [
      "another adapter's AdapterRateLimitError",
      new AdapterRateLimitError("slack", 3),
      false,
    ],
    ["a 500", new LineApiError(500, PUSH_PATH, ""), false],
    ["a 409", new LineApiError(409, PUSH_PATH, ""), false],
    ["a NetworkError", new NetworkError("line", "fetch failed"), false],
    ["a plain object", { adapter: "line", code: "RATE_LIMITED" }, false],
    ["undefined", undefined, false],
  ])("is %s rate limited: %s", (_label, error, expected) => {
    expect(isRateLimited(error)).toBe(expected);
  });
});

describe("other predicates on a 429", () => {
  // Even with the reply-token wording, a 429 never reads as a spent token.
  const error = new LineRateLimitError(
    PUSH_PATH,
    rateLimitBody(INVALID_REPLY_TOKEN_MESSAGE)
  );

  it("is final, not a spent reply token, and not an accepted retry key", () => {
    expect(isRetryableLineError(error)).toBe(false);
    expect(isInvalidReplyToken(error)).toBe(false);
    expect(isRetryKeyAccepted(error)).toBe(false);
  });

  it("leaves 5xx and transport failures retryable", () => {
    expect(isRetryableLineError(new LineApiError(503, PUSH_PATH, ""))).toBe(
      true
    );
    expect(isRetryableLineError(new NetworkError("line", "reset"))).toBe(true);
    expect(isRetryableLineError(new LineApiError(400, PUSH_PATH, ""))).toBe(
      false
    );
  });
});
