import {
  AdapterRateLimitError,
  NetworkError,
  ValidationError,
} from "@chat-adapter/shared";
import {
  createMockLogger,
  createMockState,
  type MockStateAdapter,
} from "@chat-adapter/tests";
import type { Logger } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LineApiOptions } from "../api";
import {
  batchRetryKey,
  DEFAULT_PUSH_RETRIES,
  LineDelivery,
  type LineDeliveryOptions,
  MESSAGES_PER_REQUEST,
  MULTICAST_RECIPIENT_LIMIT,
  RETRY_BASE_DELAY_MS,
} from "../delivery";
import { LineApiError, LineRateLimitError } from "../errors";
import { ReplyTokenStore } from "../reply-token";
import type {
  LineOutboundMessage,
  LineSender,
  LineTextMessage,
} from "../types";

const TOKEN = "test-access-token";
const API: LineApiOptions = {
  apiUrl: "https://api.line.me",
  channelAccessToken: TOKEN,
};
const USER = "U4af4980629a1b2c3d4e5f60718293a4b";
const GROUP = "Ca56f94637c4a1b2c3d4e5f60718293a4";
const THREAD = `line:Ubot:user:${USER}`;
const REPLY_TOKEN = "nHuyWiB7yP5Zw52FIkcQobQuGDXCTA";
const CALLER_RETRY_KEY = "123e4567-e89b-12d3-a456-426614174000";

const REPLY_PATH = "/v2/bot/message/reply";
const PUSH_PATH = "/v2/bot/message/push";
const MULTICAST_PATH = "/v2/bot/message/multicast";
const NARROWCAST_PATH = "/v2/bot/message/narrowcast";
const BROADCAST_PATH = "/v2/bot/message/broadcast";
const PROGRESS_PATH = "/v2/bot/message/progress/narrowcast";

/** A derived batch key: a version-5-style UUID with the RFC 4122 variant. */
const DERIVED_RETRY_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// ---------------------------------------------------------------------------
// fetch stub: a queue of responses, one per request
// ---------------------------------------------------------------------------

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;
type Responder = () => Response;

const fetchMock = vi.fn<FetchFn>();
let queue: Responder[] = [];

/** Queue the responses for the next requests, in order. */
function respond(...responders: Responder[]): void {
  queue.push(...responders);
}

function jsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string> = {}
): Response {
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
    status,
  });
}

/** A 2xx carrying LINE's request ID. */
function ok(requestId: string, body: unknown = {}, status = 200): Responder {
  return () => jsonResponse(body, status, { "x-line-request-id": requestId });
}

/** A reply or push answer listing the IDs LINE gave each message. */
function delivered(requestId: string, ...ids: string[]): Responder {
  return ok(requestId, {
    sentMessages: ids.map((id) => ({ id, quoteToken: `qt-${id}` })),
  });
}

function lineError(
  status: number,
  message: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): Responder {
  return () =>
    jsonResponse({ message, ...extra }, status, {
      "x-line-request-id": `req-${status}`,
      ...headers,
    });
}

const invalidReplyToken = (): Responder =>
  lineError(400, "Invalid reply token");
const serverError = (): Responder => lineError(500, "Internal server error");
const RATE_LIMIT_MESSAGE =
  "The API rate limit has been exceeded. Try again later.";
/** LINE's 429; `headers` can add the `Retry-After` a proxy might send. */
const rateLimited = (headers: Record<string, string> = {}): Responder =>
  lineError(429, RATE_LIMIT_MESSAGE, {}, headers);
const badRequest = (): Responder =>
  lineError(400, "The request body has 1 error(s)", {
    details: [{ message: "must be specified", property: "messages[0].text" }],
  });
/** The request never completed: `fetch` itself rejected. */
const networkFailure = (): Responder => () => {
  throw new TypeError("fetch failed");
};

/**
 * What a 429 carries once it reaches callers as the shared
 * AdapterRateLimitError: LINE's details and `Retry-After`.
 */
function rateLimitDetails(path: string, retryAfter?: number) {
  return {
    adapter: "line",
    code: "RATE_LIMITED",
    path,
    providerMessage: RATE_LIMIT_MESSAGE,
    requestId: "req-429",
    retryAfter,
    status: 429,
  };
}

interface SentBody {
  customAggregationUnits?: string[];
  filter?: unknown;
  limit?: unknown;
  messages: LineOutboundMessage[];
  notificationDisabled?: boolean;
  recipient?: unknown;
  replyToken?: string;
  to?: string | string[];
}

interface SentRequest {
  body: SentBody;
  headers: Record<string, string>;
  method: string;
  path: string;
  query: Record<string, string>;
}

function sent(): SentRequest[] {
  return fetchMock.mock.calls.map(([input, init]) => {
    const url = new URL(input);
    return {
      body: (typeof init.body === "string"
        ? JSON.parse(init.body)
        : undefined) as SentBody,
      headers: (init.headers ?? {}) as Record<string, string>,
      method: init.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
    };
  });
}

function sentPaths(): string[] {
  return sent().map((request) => request.path);
}

function nth(index: number): SentRequest {
  const request = sent()[index];
  if (!request) {
    throw new Error(`No request #${index}`);
  }
  return request;
}

const retryKeyOf = (request: SentRequest): string | undefined =>
  request.headers["X-Line-Retry-Key"];

beforeEach(() => {
  queue = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input) => {
    const next = queue.shift();
    if (!next) {
      throw new Error(`Unexpected request to ${input}`);
    }
    return next();
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  // Every queued response must have been requested.
  if (queue.length > 0) {
    throw new Error(`${queue.length} queued response(s) were never requested`);
  }
});

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  delivery: LineDelivery;
  logger: Logger;
  replyTokens: ReplyTokenStore;
  /** Every retry key generated, in order. */
  retryKeys: string[];
  sleep: ReturnType<typeof vi.fn<(ms: number) => Promise<void>>>;
  state: MockStateAdapter;
}

function setup(options: Partial<LineDeliveryOptions> = {}): Harness {
  const state = createMockState();
  const logger = createMockLogger();
  const replyTokens = new ReplyTokenStore({ getState: () => state });
  const retryKeys: string[] = [];
  const sleep = vi.fn<(ms: number) => Promise<void>>(() => Promise.resolve());
  const delivery = new LineDelivery({
    api: API,
    logger,
    newRetryKey: () => {
      const key = `00000000-0000-4000-8000-${String(retryKeys.length + 1).padStart(12, "0")}`;
      retryKeys.push(key);
      return key;
    },
    replyTokens,
    sleep,
    ...options,
  });
  return { delivery, logger, replyTokens, retryKeys, sleep, state };
}

/** A harness with a reply token waiting for the thread. */
async function setupWithToken(
  options: Partial<LineDeliveryOptions> = {}
): Promise<Harness> {
  const harness = setup(options);
  await harness.replyTokens.set(THREAD, REPLY_TOKEN);
  return harness;
}

const text = (n: number): LineTextMessage => ({
  text: `message ${n}`,
  type: "text",
});

const texts = (count: number): LineTextMessage[] =>
  Array.from({ length: count }, (_, index) => text(index + 1));

const userId = (n: number): string => `U${n.toString(16).padStart(32, "0")}`;

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

describe("new LineDelivery", () => {
  it("rejects a pushRetries that is not a non-negative integer", () => {
    for (const pushRetries of [-1, 1.5, Number.NaN]) {
      expect(() => setup({ pushRetries })).toThrow(ValidationError);
    }
    expect(() => setup({ pushRetries: 0 })).not.toThrow();
  });

  it("rejects a default sender that breaks LINE's field limits", () => {
    expect(() => setup({ sender: { name: "x".repeat(21) } })).toThrow(
      ValidationError
    );
    expect(() =>
      setup({
        sender: { iconUrl: `https://cdn.example.com/${"a".repeat(1977)}` },
      })
    ).toThrow(ValidationError);
    expect(() =>
      setup({
        sender: {
          iconUrl: `https://cdn.example.com/${"a".repeat(1976)}`,
          name: "x".repeat(20),
        },
      })
    ).not.toThrow();
  });

  it("exposes LINE's per-request limits", () => {
    expect(MESSAGES_PER_REQUEST).toBe(5);
    expect(MULTICAST_RECIPIENT_LIMIT).toBe(500);
    expect(DEFAULT_PUSH_RETRIES).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// send: reply token first
// ---------------------------------------------------------------------------

describe("LineDelivery.send", () => {
  it("rejects an empty message list without calling LINE", async () => {
    const { delivery } = await setupWithToken();
    await expect(delivery.send(THREAD, USER, [])).rejects.toThrow(
      ValidationError
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects a missing push target", async () => {
    const { delivery } = setup();
    await expect(delivery.send(THREAD, "", [text(1)])).rejects.toThrow(
      ValidationError
    );
  });

  it("replies with the thread's token", async () => {
    const { delivery, replyTokens } = await setupWithToken();
    respond(delivered("req-reply", "m-1", "m-2"));

    const result = await delivery.send(THREAD, USER, texts(2));

    expect(result).toEqual({
      pushCount: 0,
      requestIds: ["req-reply"],
      sentMessages: [
        { id: "m-1", quoteToken: "qt-m-1" },
        { id: "m-2", quoteToken: "qt-m-2" },
      ],
      usedReplyToken: true,
    });
    const request = nth(0);
    expect(request.path).toBe(REPLY_PATH);
    expect(request.method).toBe("POST");
    expect(request.body).toEqual({
      messages: texts(2),
      replyToken: REPLY_TOKEN,
    });
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    // The reply endpoint rejects retry keys.
    expect(retryKeyOf(request)).toBeUndefined();
    // A token is single use.
    expect(await replyTokens.take(THREAD)).toBeNull();
  });

  it("pushes when the thread has no reply token", async () => {
    const { delivery, retryKeys } = setup();
    respond(delivered("req-push", "m-1"));

    const result = await delivery.send(THREAD, USER, [text(1)]);

    expect(result).toEqual({
      pushCount: 1,
      requestIds: ["req-push"],
      sentMessages: [{ id: "m-1", quoteToken: "qt-m-1" }],
      usedReplyToken: false,
    });
    expect(nth(0).path).toBe(PUSH_PATH);
    expect(nth(0).body).toEqual({ messages: [text(1)], to: USER });
    expect(retryKeyOf(nth(0))).toBe(retryKeys[0]);
  });

  it("leaves the reply token alone when useReplyToken is false", async () => {
    const { delivery, replyTokens } = await setupWithToken();
    respond(delivered("req-push", "m-1"));

    const result = await delivery.send(THREAD, USER, [text(1)], {
      useReplyToken: false,
    });

    expect(result.usedReplyToken).toBe(false);
    expect(sentPaths()).toEqual([PUSH_PATH]);
    expect(await replyTokens.take(THREAD)).toBe(REPLY_TOKEN);
  });

  it("pushes the batch when LINE says the reply token is spent", async () => {
    const { delivery, sleep } = await setupWithToken();
    respond(invalidReplyToken(), delivered("req-push", "m-1"));

    const result = await delivery.send(THREAD, USER, [text(1)]);

    expect(sentPaths()).toEqual([REPLY_PATH, PUSH_PATH]);
    expect(nth(1).body.messages).toEqual([text(1)]);
    expect(result).toMatchObject({
      pushCount: 1,
      requestIds: ["req-push"],
      usedReplyToken: false,
    });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("restores the token and rethrows on a 429", async () => {
    const { delivery, replyTokens, sleep } = await setupWithToken();
    respond(rateLimited({ "retry-after": "7" }));

    const error = await delivery
      .send(THREAD, USER, [text(1)])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(LineRateLimitError);
    expect(error).toMatchObject(rateLimitDetails(REPLY_PATH, 7));
    // Not retried, not pushed.
    expect(sentPaths()).toEqual([REPLY_PATH]);
    expect(sleep).not.toHaveBeenCalled();
    // LINE turned the request away, so the token still works later.
    expect(await replyTokens.take(THREAD)).toBe(REPLY_TOKEN);
  });

  it("restores the token and rethrows when LINE rejects the payload", async () => {
    const { delivery, replyTokens } = await setupWithToken();
    respond(badRequest());

    const error = await delivery
      .send(THREAD, USER, [text(1)])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LineApiError);
    expect(error).toMatchObject({ status: 400 });
    expect((error as Error).message).toContain("messages[0].text");
    expect(sentPaths()).toEqual([REPLY_PATH]);
    expect(await replyTokens.take(THREAD)).toBe(REPLY_TOKEN);
  });

  it("still throws the send error when restoring the token fails", async () => {
    const { delivery, logger, state } = await setupWithToken();
    vi.mocked(state.delete).mockRejectedValueOnce(new Error("state down"));
    respond(rateLimited());

    await expect(delivery.send(THREAD, USER, [text(1)])).rejects.toMatchObject({
      status: 429,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "LINE reply token could not be restored",
      expect.objectContaining({ error: "state down", threadId: THREAD })
    );
  });

  it("retries the reply once with the same token after a 5xx", async () => {
    const { delivery, sleep } = await setupWithToken();
    respond(serverError(), delivered("req-reply", "m-1"));

    const result = await delivery.send(THREAD, USER, [text(1)]);

    expect(sentPaths()).toEqual([REPLY_PATH, REPLY_PATH]);
    expect(nth(0).body.replyToken).toBe(REPLY_TOKEN);
    expect(nth(1).body.replyToken).toBe(REPLY_TOKEN);
    expect(sleep.mock.calls).toEqual([[RETRY_BASE_DELAY_MS]]);
    expect(result).toEqual({
      pushCount: 0,
      requestIds: ["req-reply"],
      sentMessages: [{ id: "m-1", quoteToken: "qt-m-1" }],
      usedReplyToken: true,
    });
  });

  it("retries the reply once after a network failure", async () => {
    const { delivery } = await setupWithToken();
    respond(networkFailure(), delivered("req-reply", "m-1"));

    const result = await delivery.send(THREAD, USER, [text(1)]);

    expect(sentPaths()).toEqual([REPLY_PATH, REPLY_PATH]);
    expect(result.usedReplyToken).toBe(true);
  });

  it("treats the batch as delivered when the retry finds the token spent", async () => {
    const { delivery, logger } = await setupWithToken();
    respond(serverError(), invalidReplyToken());

    const result = await delivery.send(THREAD, USER, texts(2));

    // Pushing would show the same messages twice.
    expect(sentPaths()).toEqual([REPLY_PATH, REPLY_PATH]);
    expect(result).toEqual({
      pushCount: 0,
      requestIds: [],
      sentMessages: [],
      usedReplyToken: true,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("treating the batch as delivered"),
      { messages: 2, threadId: THREAD }
    );
  });

  it("still pushes later batches after a presumed-delivered reply", async () => {
    const { delivery } = await setupWithToken();
    respond(serverError(), invalidReplyToken(), delivered("req-push", "m-6"));

    const result = await delivery.send(THREAD, USER, texts(6));

    expect(sentPaths()).toEqual([REPLY_PATH, REPLY_PATH, PUSH_PATH]);
    expect(nth(2).body.messages).toEqual([text(6)]);
    expect(result).toMatchObject({ pushCount: 1, usedReplyToken: true });
  });

  it("rethrows when the reply retry fails too, keeping the token spent", async () => {
    const { delivery, replyTokens } = await setupWithToken();
    respond(serverError(), serverError());

    await expect(delivery.send(THREAD, USER, [text(1)])).rejects.toMatchObject({
      status: 500,
    });
    // No push: whether the reply landed is unknown.
    expect(sentPaths()).toEqual([REPLY_PATH, REPLY_PATH]);
    // After a 5xx LINE may have spent the token, so it is not handed back.
    expect(await replyTokens.take(THREAD)).toBeNull();
  });

  it("rethrows a 4xx on the reply retry without restoring the token", async () => {
    const { delivery, replyTokens } = await setupWithToken();
    respond(networkFailure(), rateLimited());

    const error = await delivery
      .send(THREAD, USER, [text(1)])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(LineRateLimitError);
    expect(error).toMatchObject(rateLimitDetails(REPLY_PATH));
    expect(await replyTokens.take(THREAD)).toBeNull();
  });

  it("pushes when the reply-token lookup fails", async () => {
    const { delivery, logger, state } = await setupWithToken();
    vi.mocked(state.get).mockRejectedValueOnce(new Error("redis down"));
    respond(delivered("req-push", "m-1"));

    const result = await delivery.send(THREAD, USER, [text(1)]);

    expect(sentPaths()).toEqual([PUSH_PATH]);
    expect(result.usedReplyToken).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      "LINE reply token lookup failed; pushing instead",
      { error: "redis down", threadId: THREAD }
    );
  });

  // -------------------------------------------------------------------------
  // Batching
  // -------------------------------------------------------------------------

  it("replies with the first five messages and pushes the sixth", async () => {
    const { delivery, retryKeys } = await setupWithToken();
    respond(
      delivered("req-reply", "m-1", "m-2", "m-3", "m-4", "m-5"),
      delivered("req-push", "m-6")
    );

    const result = await delivery.send(THREAD, USER, texts(6));

    expect(sentPaths()).toEqual([REPLY_PATH, PUSH_PATH]);
    expect(nth(0).body.messages).toEqual(texts(5));
    expect(nth(1).body).toEqual({ messages: [text(6)], to: USER });
    expect(retryKeyOf(nth(1))).toBe(retryKeys[0]);
    expect(result).toEqual({
      pushCount: 1,
      requestIds: ["req-reply", "req-push"],
      sentMessages: ["m-1", "m-2", "m-3", "m-4", "m-5", "m-6"].map((id) => ({
        id,
        quoteToken: `qt-${id}`,
      })),
      usedReplyToken: true,
    });
  });

  it("pushes every batch with its own retry key when there is no token", async () => {
    const { delivery, retryKeys } = setup();
    respond(
      delivered("req-1", "a"),
      delivered("req-2", "b"),
      delivered("req-3", "c")
    );

    const result = await delivery.send(THREAD, GROUP, texts(11));

    expect(sentPaths()).toEqual([PUSH_PATH, PUSH_PATH, PUSH_PATH]);
    expect(sent().map((request) => request.body.messages.length)).toEqual([
      5, 5, 1,
    ]);
    expect(sent().map((request) => request.body.to)).toEqual([
      GROUP,
      GROUP,
      GROUP,
    ]);
    expect(sent().map(retryKeyOf)).toEqual(retryKeys);
    expect(new Set(retryKeys).size).toBe(3);
    expect(result).toMatchObject({
      pushCount: 3,
      requestIds: ["req-1", "req-2", "req-3"],
      usedReplyToken: false,
    });
    expect(result.sentMessages.map((message) => message.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("stops at a failing batch and logs what already went out", async () => {
    const { delivery, logger } = await setupWithToken();
    respond(delivered("req-reply", "m-1"), badRequest());

    await expect(delivery.send(THREAD, USER, texts(7))).rejects.toThrow(
      LineApiError
    );
    expect(sentPaths()).toEqual([REPLY_PATH, PUSH_PATH]);
    expect(logger.warn).toHaveBeenCalledWith(
      "LINE delivery failed after earlier batches went out",
      expect.objectContaining({
        delivered: 5,
        requestIds: ["req-reply"],
        threadId: THREAD,
        total: 7,
      })
    );
  });

  // -------------------------------------------------------------------------
  // Push retries
  // -------------------------------------------------------------------------

  it("retries a push after 5xx responses with the same retry key", async () => {
    const { delivery, retryKeys, sleep } = setup();
    respond(serverError(), serverError(), delivered("req-push", "m-1"));

    const result = await delivery.send(THREAD, USER, [text(1)]);

    expect(sentPaths()).toEqual([PUSH_PATH, PUSH_PATH, PUSH_PATH]);
    expect(retryKeys).toHaveLength(1);
    expect(sent().map(retryKeyOf)).toEqual([
      retryKeys[0],
      retryKeys[0],
      retryKeys[0],
    ]);
    // Exponential backoff: 250 ms, then 500 ms.
    expect(sleep.mock.calls).toEqual([
      [RETRY_BASE_DELAY_MS],
      [RETRY_BASE_DELAY_MS * 2],
    ]);
    expect(result).toMatchObject({ pushCount: 1, requestIds: ["req-push"] });
  });

  it("retries a push after a network failure with the same retry key", async () => {
    const { delivery, retryKeys } = setup();
    respond(networkFailure(), delivered("req-push", "m-1"));

    await delivery.send(THREAD, USER, [text(1)]);

    expect(sent().map(retryKeyOf)).toEqual([retryKeys[0], retryKeys[0]]);
  });

  it("counts a 409 as delivered, using LINE's record of the first attempt", async () => {
    const { delivery } = setup();
    respond(
      serverError(),
      lineError(
        409,
        "The retry key is already accepted",
        { sentMessages: [{ id: "m-1", quoteToken: "qt-m-1" }] },
        { "x-line-accepted-request-id": "req-original" }
      )
    );

    const result = await delivery.send(THREAD, USER, [text(1)]);

    expect(result).toEqual({
      pushCount: 1,
      requestIds: ["req-original"],
      sentMessages: [{ id: "m-1", quoteToken: "qt-m-1" }],
      usedReplyToken: false,
    });
  });

  it("counts a 409 without a body as delivered", async () => {
    const { delivery } = setup();
    respond(
      () =>
        new Response("", {
          headers: { "x-line-accepted-request-id": "req-original" },
          status: 409,
        })
    );

    const result = await delivery.send(THREAD, USER, [text(1)]);

    expect(result).toMatchObject({
      pushCount: 1,
      requestIds: ["req-original"],
      sentMessages: [],
    });
  });

  it("throws once the push retries are exhausted", async () => {
    const { delivery, retryKeys, sleep } = setup();
    respond(serverError(), networkFailure(), serverError());

    await expect(delivery.send(THREAD, USER, [text(1)])).rejects.toMatchObject({
      status: 500,
    });
    // The first attempt plus DEFAULT_PUSH_RETRIES, all with one key.
    expect(sentPaths()).toEqual([PUSH_PATH, PUSH_PATH, PUSH_PATH]);
    expect(new Set(sent().map(retryKeyOf))).toEqual(new Set(retryKeys));
    expect(sleep).toHaveBeenCalledTimes(DEFAULT_PUSH_RETRIES);
  });

  it("surfaces the last network failure as a NetworkError", async () => {
    const { delivery } = setup({ pushRetries: 1 });
    respond(networkFailure(), networkFailure());

    await expect(delivery.send(THREAD, USER, [text(1)])).rejects.toThrow(
      NetworkError
    );
  });

  it("honors pushRetries: 0", async () => {
    const { delivery, sleep } = setup({ pushRetries: 0 });
    respond(serverError());

    await expect(delivery.send(THREAD, USER, [text(1)])).rejects.toThrow(
      LineApiError
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not retry a rate-limited push", async () => {
    const { delivery, sleep } = setup();
    respond(rateLimited({ "retry-after": "30" }));

    const error = await delivery
      .send(THREAD, USER, [text(1)])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(LineRateLimitError);
    expect(error).toMatchObject(rateLimitDetails(PUSH_PATH, 30));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("stops at a rate-limited batch after the reply went out", async () => {
    const { delivery, logger, replyTokens, sleep } = await setupWithToken();
    respond(delivered("req-reply", "m-1"), rateLimited());

    const error = await delivery
      .send(THREAD, USER, texts(6))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(LineRateLimitError);
    expect(error).toMatchObject(rateLimitDetails(PUSH_PATH));
    expect(sentPaths()).toEqual([REPLY_PATH, PUSH_PATH]);
    expect(sleep).not.toHaveBeenCalled();
    // The token was spent on the first batch, so there is nothing to restore.
    expect(await replyTokens.take(THREAD)).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      "LINE delivery failed after earlier batches went out",
      expect.objectContaining({ delivered: 5, requestIds: ["req-reply"] })
    );
  });

  it("does not retry other 4xx push failures", async () => {
    const { delivery } = setup();
    respond(lineError(403, "Access to this API is not available"));

    await expect(delivery.send(THREAD, USER, [text(1)])).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      status: 403,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // Sender and notifications
  // -------------------------------------------------------------------------

  it("applies the default sender without overriding an explicit one", async () => {
    const sender: LineSender = {
      iconUrl: "https://cdn.example.com/bot.png",
      name: "Support Bot",
    };
    const { delivery } = await setupWithToken({ sender });
    const explicit: LineTextMessage = {
      sender: { name: "Agent Mai" },
      text: "hi",
      type: "text",
    };
    const plain = text(1);
    respond(delivered("req-reply", "m-1", "m-2"));

    await delivery.send(THREAD, USER, [plain, explicit]);

    expect(nth(0).body.messages).toEqual([
      { ...plain, sender },
      { ...explicit, sender: { name: "Agent Mai" } },
    ]);
    // The caller's message objects are left untouched.
    expect(plain.sender).toBeUndefined();
  });

  it("applies the default sender to pushes too", async () => {
    const sender: LineSender = { name: "Support Bot" };
    const { delivery } = setup({ sender });
    respond(delivered("req-push", "m-1"));

    await delivery.send(THREAD, USER, [text(1)]);

    expect(nth(0).body.messages).toEqual([{ ...text(1), sender }]);
  });

  it("forwards the instance notificationDisabled to replies and pushes", async () => {
    const { delivery } = await setupWithToken({ notificationDisabled: true });
    respond(
      delivered("req-reply", "1", "2", "3", "4", "5"),
      delivered("req-push", "6")
    );

    await delivery.send(THREAD, USER, texts(6));

    expect(nth(0).body.notificationDisabled).toBe(true);
    expect(nth(1).body.notificationDisabled).toBe(true);
  });

  it("lets one send override notificationDisabled", async () => {
    const quiet = setup({ notificationDisabled: true });
    respond(delivered("req-1", "m-1"));
    await quiet.delivery.send(THREAD, USER, [text(1)], {
      notificationDisabled: false,
    });
    // `false` is LINE's default, so the field is simply left out.
    expect(nth(0).body).not.toHaveProperty("notificationDisabled");

    const loud = await setupWithToken();
    respond(delivered("req-2", "m-2"));
    await loud.delivery.send(THREAD, USER, [text(2)], {
      notificationDisabled: true,
    });
    expect(nth(1).body).toEqual({
      messages: [text(2)],
      notificationDisabled: true,
      replyToken: REPLY_TOKEN,
    });
  });
});

// ---------------------------------------------------------------------------
// Bulk sends
// ---------------------------------------------------------------------------

describe("LineDelivery.broadcast", () => {
  it("sends every friend the messages under a fresh retry key", async () => {
    const sender: LineSender = { name: "News" };
    const { delivery, retryKeys } = setup({ sender });
    respond(ok("req-broadcast"));

    const result = await delivery.broadcast([text(1)], {
      notificationDisabled: true,
    });

    expect(result).toEqual({
      alreadyAccepted: false,
      requestId: "req-broadcast",
      retryKey: retryKeys[0],
    });
    const request = nth(0);
    expect(request.path).toBe(BROADCAST_PATH);
    expect(request.method).toBe("POST");
    expect(request.body).toEqual({
      messages: [{ ...text(1), sender }],
      notificationDisabled: true,
    });
    expect(retryKeyOf(request)).toBe(retryKeys[0]);
  });

  it("uses a caller's UUID retry key and rejects anything else", async () => {
    const { delivery } = setup();
    respond(ok("req-broadcast"));

    const result = await delivery.broadcast([text(1)], {
      retryKey: CALLER_RETRY_KEY,
    });
    expect(result.retryKey).toBe(CALLER_RETRY_KEY);
    expect(retryKeyOf(nth(0))).toBe(CALLER_RETRY_KEY);
    expect(nth(0).body).toEqual({ messages: [text(1)] });

    await expect(
      delivery.broadcast([text(1)], { retryKey: "not-a-uuid" })
    ).rejects.toThrow(ValidationError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects an empty or oversized message list", async () => {
    const { delivery } = setup();
    await expect(delivery.broadcast([])).rejects.toThrow(ValidationError);
    await expect(delivery.broadcast(texts(6))).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries with the same key and reports a 409 as already accepted", async () => {
    const { delivery, sleep } = setup();
    respond(
      serverError(),
      lineError(
        409,
        "The retry key is already accepted",
        {},
        { "x-line-accepted-request-id": "req-original" }
      )
    );

    const result = await delivery.broadcast([text(1)], {
      retryKey: CALLER_RETRY_KEY,
    });

    expect(result).toEqual({
      alreadyAccepted: true,
      requestId: "req-original",
      retryKey: CALLER_RETRY_KEY,
    });
    expect(sent().map(retryKeyOf)).toEqual([
      CALLER_RETRY_KEY,
      CALLER_RETRY_KEY,
    ]);
    expect(sleep.mock.calls).toEqual([[RETRY_BASE_DELAY_MS]]);
  });

  it("does not retry a rate-limited broadcast", async () => {
    const { delivery, sleep } = setup();
    respond(rateLimited({ "retry-after": "60" }));

    const error = await delivery
      .broadcast([text(1)])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(LineRateLimitError);
    expect(error).toMatchObject(rateLimitDetails(BROADCAST_PATH, 60));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("LineDelivery.multicast", () => {
  it("splits 1,200 recipients into three requests with their own keys", async () => {
    const { delivery, retryKeys } = setup();
    const users = Array.from({ length: 1200 }, (_, index) => userId(index));
    respond(ok("req-m1"), ok("req-m2"), ok("req-m3"));

    const result = await delivery.multicast(users, [text(1)]);

    expect(sentPaths()).toEqual([
      MULTICAST_PATH,
      MULTICAST_PATH,
      MULTICAST_PATH,
    ]);
    const batches = sent().map((request) => request.body.to as string[]);
    expect(batches.map((batch) => batch.length)).toEqual([500, 500, 200]);
    // Recipients keep their order across requests.
    expect(batches.flat()).toEqual(users);
    expect(sent().map(retryKeyOf)).toEqual(retryKeys);
    expect(new Set(retryKeys).size).toBe(3);
    expect(result).toEqual({
      recipientCount: 1200,
      requests: [
        { alreadyAccepted: false, requestId: "req-m1", retryKey: retryKeys[0] },
        { alreadyAccepted: false, requestId: "req-m2", retryKey: retryKeys[1] },
        { alreadyAccepted: false, requestId: "req-m3", retryKey: retryKeys[2] },
      ],
    });
  });

  it("sends one request with the messages, sender, and options", async () => {
    const sender: LineSender = { name: "Promo" };
    const { delivery } = setup({ sender });
    respond(ok("req-m"));

    await delivery.multicast([userId(1), userId(2)], texts(2), {
      customAggregationUnits: ["promotion_a"],
      notificationDisabled: true,
      retryKey: CALLER_RETRY_KEY,
    });

    expect(nth(0).body).toEqual({
      customAggregationUnits: ["promotion_a"],
      messages: texts(2).map((message) => ({ ...message, sender })),
      notificationDisabled: true,
      to: [userId(1), userId(2)],
    });
    expect(retryKeyOf(nth(0))).toBe(CALLER_RETRY_KEY);
  });

  it("sends to a repeated user once", async () => {
    const { delivery } = setup();
    respond(ok("req-m"));

    const result = await delivery.multicast(
      [userId(1), userId(2), userId(1)],
      [text(1)]
    );

    expect(nth(0).body.to).toEqual([userId(1), userId(2)]);
    expect(result.recipientCount).toBe(2);
  });

  it("validates recipients, messages, and aggregation units", async () => {
    const { delivery } = setup();
    const invalid: Parameters<LineDelivery["multicast"]>[] = [
      [[], [text(1)]],
      [[GROUP], [text(1)]],
      [["U123"], [text(1)]],
      [[userId(1)], []],
      [[userId(1)], texts(6)],
      [[userId(1)], [text(1)], { customAggregationUnits: ["a", "b"] }],
      [[userId(1)], [text(1)], { customAggregationUnits: ["has space"] }],
      [[userId(1)], [text(1)], { customAggregationUnits: ["x".repeat(31)] }],
      [[userId(1)], [text(1)], { retryKey: "not-a-uuid" }],
    ];

    for (const args of invalid) {
      await expect(delivery.multicast(...args)).rejects.toThrow(
        ValidationError
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("omits an empty aggregation unit list", async () => {
    const { delivery } = setup();
    respond(ok("req-m"));
    await delivery.multicast([userId(1)], [text(1)], {
      customAggregationUnits: [],
    });
    expect(nth(0).body).toEqual({ messages: [text(1)], to: [userId(1)] });
  });

  it("refuses a caller retry key that would have to cover several requests", async () => {
    const { delivery } = setup();
    const users = Array.from(
      { length: MULTICAST_RECIPIENT_LIMIT + 1 },
      (_, index) => userId(index)
    );

    await expect(
      delivery.multicast(users, [text(1)], { retryKey: CALLER_RETRY_KEY })
    ).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries a chunk with its own key and treats 409 as success", async () => {
    const { delivery, retryKeys } = setup();
    const users = Array.from({ length: 600 }, (_, index) => userId(index));
    respond(
      ok("req-m1"),
      networkFailure(),
      lineError(
        409,
        "The retry key is already accepted",
        {},
        { "x-line-accepted-request-id": "req-m2" }
      )
    );

    const result = await delivery.multicast(users, [text(1)]);

    expect(sent().map(retryKeyOf)).toEqual([
      retryKeys[0],
      retryKeys[1],
      retryKeys[1],
    ]);
    expect(result.requests).toEqual([
      { alreadyAccepted: false, requestId: "req-m1", retryKey: retryKeys[0] },
      { alreadyAccepted: true, requestId: "req-m2", retryKey: retryKeys[1] },
    ]);
  });

  it("stops at a failing chunk and logs what already went out", async () => {
    const { delivery, logger } = setup();
    const users = Array.from({ length: 700 }, (_, index) => userId(index));
    respond(ok("req-m1"), rateLimited());

    const error = await delivery
      .multicast(users, [text(1)])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(LineRateLimitError);
    expect(error).toMatchObject(rateLimitDetails(MULTICAST_PATH));
    // Not retried: one request per chunk.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith(
      "LINE multicast failed after earlier requests went out",
      expect.objectContaining({ delivered: 500, total: 700 })
    );
  });
});

describe("LineDelivery.narrowcast", () => {
  it("sends the recipient, filter, and limit LINE expects", async () => {
    const { delivery, retryKeys } = setup();
    respond(ok("req-narrow", {}, 202));
    const recipient = {
      and: [
        { audienceGroupId: 5_614_991_017_776, type: "audience" as const },
        {
          not: { requestId: "req-earlier", type: "redelivery" as const },
          type: "operator" as const,
        },
      ],
      type: "operator" as const,
    };
    const filter = {
      demographic: {
        or: [
          {
            gte: "age_20" as const,
            lt: "age_40" as const,
            type: "age" as const,
          },
          { oneOf: ["female" as const], type: "gender" as const },
          { oneOf: ["th_01"], type: "area" as const },
        ],
        type: "operator" as const,
      },
    };
    const limit = { forbidPartialDelivery: true, upToRemainingQuota: true };

    const result = await delivery.narrowcast([text(1)], {
      filter,
      limit,
      notificationDisabled: true,
      recipient,
    });

    expect(result).toEqual({
      alreadyAccepted: false,
      requestId: "req-narrow",
      retryKey: retryKeys[0],
    });
    const request = nth(0);
    expect(request.path).toBe(NARROWCAST_PATH);
    expect(request.body).toEqual({
      filter,
      limit,
      messages: [text(1)],
      notificationDisabled: true,
      recipient,
    });
    expect(retryKeyOf(request)).toBe(retryKeys[0]);
  });

  it("sends only the messages when no targeting is given", async () => {
    const { delivery } = setup();
    respond(ok("req-narrow", {}, 202));

    await delivery.narrowcast([text(1)]);

    expect(nth(0).body).toEqual({ messages: [text(1)] });
  });

  it("validates the limit, messages, and retry key", async () => {
    const { delivery } = setup();
    const invalid: Parameters<LineDelivery["narrowcast"]>[] = [
      [[]],
      [texts(6)],
      [[text(1)], { limit: { max: 0 } }],
      [[text(1)], { limit: { max: 1.5 } }],
      [[text(1)], { limit: { forbidPartialDelivery: true } }],
      [[text(1)], { retryKey: "12345" }],
    ];

    for (const args of invalid) {
      await expect(delivery.narrowcast(...args)).rejects.toThrow(
        ValidationError
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retries a 5xx with the same key", async () => {
    const { delivery, retryKeys } = setup();
    respond(serverError(), ok("req-narrow", {}, 202));

    const result = await delivery.narrowcast([text(1)], {
      limit: { max: 100 },
    });

    expect(sent().map(retryKeyOf)).toEqual([retryKeys[0], retryKeys[0]]);
    expect(result.requestId).toBe("req-narrow");
  });

  it("does not retry a rate-limited narrowcast", async () => {
    const { delivery, sleep } = setup();
    respond(rateLimited());

    const error = await delivery
      .narrowcast([text(1)])
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(LineRateLimitError);
    expect(error).toMatchObject(rateLimitDetails(NARROWCAST_PATH));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("LineDelivery.getNarrowcastProgress", () => {
  it("looks up a narrowcast by its request ID", async () => {
    const { delivery } = setup();
    const progress = {
      acceptedTime: "2026-10-09T10:15:30.121Z",
      completedTime: "2026-10-09T10:16:02.000Z",
      failureCount: 0,
      phase: "succeeded",
      successCount: 120,
      targetCount: 120,
    };
    respond(ok("req-progress", progress));

    expect(await delivery.getNarrowcastProgress("req-narrow")).toEqual(
      progress
    );
    const request = nth(0);
    expect(request.method).toBe("GET");
    expect(request.path).toBe(PROGRESS_PATH);
    expect(request.query).toEqual({ requestId: "req-narrow" });
    // LINE rejects retry keys outside the four send endpoints.
    expect(retryKeyOf(request)).toBeUndefined();
  });

  it("retries a 5xx", async () => {
    const { delivery, sleep } = setup();
    respond(serverError(), ok("req-progress", { phase: "sending" }));

    expect(await delivery.getNarrowcastProgress("req-narrow")).toEqual({
      phase: "sending",
    });
    expect(sleep.mock.calls).toEqual([[RETRY_BASE_DELAY_MS]]);
    expect(sent().every((request) => !retryKeyOf(request))).toBe(true);
  });

  it("rejects an empty request ID", async () => {
    const { delivery } = setup();
    await expect(delivery.getNarrowcastProgress("")).rejects.toThrow(
      ValidationError
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails on an empty response body", async () => {
    const { delivery } = setup();
    respond(() => new Response("", { status: 200 }));
    await expect(delivery.getNarrowcastProgress("req-narrow")).rejects.toThrow(
      NetworkError
    );
  });

  it("does not retry a 429", async () => {
    const { delivery, sleep } = setup();
    respond(rateLimited({ "retry-after": "5" }));

    const error = await delivery
      .getNarrowcastProgress("req-narrow")
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(LineRateLimitError);
    expect(error).toMatchObject(rateLimitDetails(PROGRESS_PATH, 5));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("surfaces a 404 for an unknown request ID", async () => {
    const { delivery } = setup();
    respond(lineError(404, "Not found"));
    await expect(
      delivery.getNarrowcastProgress("req-unknown")
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
  });
});

describe("batchRetryKey", () => {
  it("keeps a single batch on the caller's key and derives stable distinct keys for more", () => {
    const key = "123e4567-e89b-42d3-a456-426614174000";
    expect(batchRetryKey(key, 0, 1)).toBe(key);

    const keys = [0, 1, 2].map((index) => batchRetryKey(key, index, 3));
    expect(new Set(keys).size).toBe(3);
    expect(keys).toEqual(
      [0, 1, 2].map((index) => batchRetryKey(key.toUpperCase(), index, 3))
    );
    for (const derived of keys) {
      expect(derived).toMatch(DERIVED_RETRY_KEY_PATTERN);
    }
  });
});
