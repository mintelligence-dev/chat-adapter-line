import {
  AdapterRateLimitError,
  NetworkError,
  ValidationError,
} from "@chat-adapter/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  callLineApi,
  DEFAULT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_MAX_DOWNLOAD_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  downloadLineContent,
  downloadTooLargeError,
  type LineApiOptions,
  requestLineApi,
  resolveDownloadLimits,
  sendLineRequest,
} from "../api";
import {
  isRateLimited,
  isRetryableLineError,
  LineApiError,
  LineRateLimitError,
} from "../errors";

const TOKEN = "test-access-token";
const API: LineApiOptions = {
  apiUrl: "https://api.line.me",
  blobApiUrl: "https://api-data.line.me",
  channelAccessToken: TOKEN,
};
const PUSH_PATH = "/v2/bot/message/push";
const CONTENT_PATH = "/v2/bot/message/100001/content";
const RETRY_KEY = "123e4567-e89b-12d3-a456-426614174000";
const RATE_LIMIT_MESSAGE =
  "The API rate limit has been exceeded. Try again later.";

// ---------------------------------------------------------------------------
// fetch stub
// ---------------------------------------------------------------------------

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

const fetchMock = vi.fn<FetchFn>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What the nth fetch call sent. */
function sent(call = 0) {
  const [input, init] = fetchMock.mock.calls[call] ?? [];
  return {
    body: init?.body,
    headers: (init?.headers ?? {}) as Record<string, string>,
    method: init?.method,
    signal: init?.signal,
    url: new URL(input ?? "about:blank"),
  };
}

function respond(response: () => Response): void {
  fetchMock.mockImplementation(() => Promise.resolve(response()));
}

/** A fetch that never answers and fails only when its signal aborts — as fetch does. */
function hangUntilAborted(): void {
  fetchMock.mockImplementation(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const { signal } = init;
        if (!signal) {
          reject(new Error("The request has no AbortSignal"));
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      })
  );
}

/**
 * A response whose body sends `first` and then stalls until the request's
 * signal aborts, erroring the way a fetch body does.
 */
function stallAfter(first: string, headers: Record<string, string> = {}): void {
  fetchMock.mockImplementation((_input, init) => {
    const { signal } = init;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(first));
        signal?.addEventListener(
          "abort",
          () => controller.error(signal.reason),
          { once: true }
        );
      },
    });
    return Promise.resolve(new Response(body, { headers, status: 200 }));
  });
}

/**
 * A body of `chunks` chunks of `size` bytes that is only read on demand and
 * records how far it was read and whether it was cancelled.
 */
function trackedBody(chunks: number, size: number) {
  const state = { cancelled: false, pulls: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      cancel() {
        state.cancelled = true;
      },
      pull(controller) {
        if (state.pulls >= chunks) {
          controller.close();
          return;
        }
        state.pulls += 1;
        controller.enqueue(new Uint8Array(size).fill(0x61));
      },
    },
    { highWaterMark: 0 }
  );
  return { state, stream };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the promise to reject");
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

describe("requestLineApi", () => {
  it("sends the token, JSON body, and retry key, and returns LINE's IDs", async () => {
    respond(
      () =>
        new Response(JSON.stringify({ sentMessages: [{ id: "1" }] }), {
          headers: { "x-line-request-id": "req-1" },
          status: 200,
        })
    );

    const result = await requestLineApi(API, PUSH_PATH, {
      body: { messages: [], to: "U1" },
      retryKey: RETRY_KEY,
    });

    expect(result).toEqual({
      data: { sentMessages: [{ id: "1" }] },
      requestId: "req-1",
      status: 200,
    });
    const request = sent();
    expect(request.url.toString()).toBe(`https://api.line.me${PUSH_PATH}`);
    expect(request.method).toBe("POST");
    expect(request.headers).toEqual({
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "X-Line-Retry-Key": RETRY_KEY,
    });
    expect(request.body).toBe(JSON.stringify({ messages: [], to: "U1" }));
    expect(request.signal).toBeInstanceOf(AbortSignal);
  });

  it("resolves the token per request and routes blob requests with a query", async () => {
    respond(() => new Response("", { status: 200 }));
    const getChannelAccessToken = vi.fn(() => Promise.resolve("rotated"));

    const result = await requestLineApi(
      { ...API, channelAccessToken: undefined, getChannelAccessToken },
      "/v2/bot/message/1/content/transcoding",
      { blob: true, query: { limit: 5, skip: undefined } }
    );

    expect(result).toEqual({ data: null, requestId: undefined, status: 200 });
    expect(getChannelAccessToken).toHaveBeenCalledTimes(1);
    const request = sent();
    expect(request.headers).toEqual({ Authorization: "Bearer rotated" });
    expect(request.method).toBe("GET");
    expect(request.url.toString()).toBe(
      "https://api-data.line.me/v2/bot/message/1/content/transcoding?limit=5"
    );
  });

  it("maps non-2xx responses to LineApiError", async () => {
    respond(
      () =>
        new Response(JSON.stringify({ message: "Invalid reply token" }), {
          headers: { "x-line-request-id": "req-400" },
          status: 400,
        })
    );

    const error = await caught(
      callLineApi(API, "/v2/bot/message/reply", { body: {} })
    );

    expect(error).toBeInstanceOf(LineApiError);
    expect(error).toMatchObject({
      providerMessage: "Invalid reply token",
      requestId: "req-400",
      status: 400,
    });
  });

  it.each([
    [
      "callLineApi",
      () => callLineApi(API, PUSH_PATH, { body: {}, retryKey: RETRY_KEY }),
      PUSH_PATH,
    ],
    [
      "requestLineApi",
      () => requestLineApi(API, PUSH_PATH, { body: {}, retryKey: RETRY_KEY }),
      PUSH_PATH,
    ],
    [
      "sendLineRequest",
      () => sendLineRequest(API, "/v2/bot/info"),
      "/v2/bot/info",
    ],
    [
      "downloadLineContent",
      () => downloadLineContent(API, CONTENT_PATH),
      CONTENT_PATH,
    ],
  ])("maps a 429 from %s to LineRateLimitError", async (_name, call, path) => {
    respond(
      () =>
        new Response(JSON.stringify({ message: RATE_LIMIT_MESSAGE }), {
          headers: { "retry-after": "7", "x-line-request-id": "req-429" },
          status: 429,
        })
    );

    const error = await caught(call());

    // Cross-adapter code checks the shared class; LINE code keeps its details.
    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(LineRateLimitError);
    expect(error).not.toBeInstanceOf(LineApiError);
    expect(error).toMatchObject({
      adapter: "line",
      code: "RATE_LIMITED",
      details: [],
      path,
      providerMessage: RATE_LIMIT_MESSAGE,
      raw: { message: RATE_LIMIT_MESSAGE },
      requestId: "req-429",
      retryAfter: 7,
      status: 429,
    });
    expect(isRateLimited(error)).toBe(true);
    expect(isRetryableLineError(error)).toBe(false);
  });

  it("leaves retryAfter unset on a 429 without Retry-After, as LINE sends it", async () => {
    respond(
      () =>
        new Response(JSON.stringify({ message: RATE_LIMIT_MESSAGE }), {
          headers: { "x-line-request-id": "req-429" },
          status: 429,
        })
    );

    const error = await caught(callLineApi(API, PUSH_PATH, { body: {} }));

    expect(error).toBeInstanceOf(LineRateLimitError);
    expect((error as LineRateLimitError).retryAfter).toBeUndefined();
    expect((error as LineRateLimitError).requestId).toBe("req-429");
  });

  it("maps transport failures to NetworkError", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));

    const error = await caught(callLineApi(API, "/v2/bot/info"));

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toBe("Request to /v2/bot/info failed");
  });

  it("rejects a body that is not JSON", async () => {
    respond(() => new Response("<html>", { status: 200 }));
    await expect(callLineApi(API, "/v2/bot/info")).rejects.toThrow(
      "/v2/bot/info returned a body that is not JSON"
    );
  });

  it("fails without a channel access token, before sending anything", async () => {
    await expect(
      callLineApi({ apiUrl: API.apiUrl }, "/v2/bot/info")
    ).rejects.toThrow(NetworkError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Request deadline
// ---------------------------------------------------------------------------

describe("request deadline", () => {
  it("gives every request 10 seconds by default", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    respond(() => new Response("{}", { status: 200 }));

    await callLineApi(API, "/v2/bot/info");

    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(10_000);
    expect(timeout).toHaveBeenCalledWith(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(sent().signal).toBe(timeout.mock.results[0]?.value);
  });

  it("uses requestTimeoutMs, and timeoutMs for a single request", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    respond(() => new Response("{}", { status: 200 }));

    await callLineApi({ ...API, requestTimeoutMs: 5000 }, "/v2/bot/info");
    await sendLineRequest({ ...API, requestTimeoutMs: 5000 }, "/v2/bot/info", {
      timeoutMs: 1234,
    });

    expect(timeout.mock.calls).toEqual([[5000], [1234]]);
  });

  it("falls back to the default for unusable values and clamps the rest", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    respond(() => new Response("{}", { status: 200 }));

    for (const requestTimeoutMs of [Number.NaN, 0, -1]) {
      await callLineApi({ ...API, requestTimeoutMs }, "/v2/bot/info");
    }
    await callLineApi({ ...API, requestTimeoutMs: 1.2 }, "/v2/bot/info");
    await callLineApi(
      { ...API, requestTimeoutMs: Number.POSITIVE_INFINITY },
      "/v2/bot/info"
    );

    expect(timeout.mock.calls).toEqual([
      [DEFAULT_REQUEST_TIMEOUT_MS],
      [DEFAULT_REQUEST_TIMEOUT_MS],
      [DEFAULT_REQUEST_TIMEOUT_MS],
      [2],
      // Longer timers fire at once in Node.js, so they are clamped.
      [2_147_483_647],
    ]);
  });

  it("fails with a NetworkError once the deadline passes", async () => {
    hangUntilAborted();

    const error = await caught(
      requestLineApi({ ...API, requestTimeoutMs: 20 }, PUSH_PATH, {
        body: { messages: [], to: "U1" },
        retryKey: RETRY_KEY,
      })
    );

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as NetworkError).adapter).toBe("line");
    expect((error as Error).message).toBe(
      `Request to ${PUSH_PATH} failed: timed out after 20 ms (requestTimeoutMs)`
    );
    // Push retries reuse the retry key, so a timed-out push is safe to retry.
    expect(isRetryableLineError(error)).toBe(true);
    expect(sent().headers["X-Line-Retry-Key"]).toBe(RETRY_KEY);
    expect(sent().headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("names a per-request deadline as such", async () => {
    hangUntilAborted();
    await expect(
      sendLineRequest(API, "/v2/bot/info", { timeoutMs: 20 })
    ).rejects.toThrow("timed out after 20 ms (timeoutMs)");
  });

  it("also times out a response body that stalls", async () => {
    stallAfter('{"partial":');

    const error = await caught(
      requestLineApi({ ...API, requestTimeoutMs: 20 }, "/v2/bot/info")
    );

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toBe(
      "Reading the response from /v2/bot/info failed: timed out after 20 ms (requestTimeoutMs)"
    );
  });
});

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

describe("downloadLineContent", () => {
  it("downloads from the data API with the channel token", async () => {
    respond(
      () =>
        new Response("jpeg-bytes", {
          headers: { "content-type": "image/jpeg" },
          status: 200,
        })
    );

    const result = await downloadLineContent(API, CONTENT_PATH);

    expect(result.contentType).toBe("image/jpeg");
    expect(result.data.toString()).toBe("jpeg-bytes");
    const request = sent();
    expect(request.url.toString()).toBe(
      `https://api-data.line.me${CONTENT_PATH}`
    );
    expect(request.method).toBe("GET");
    expect(request.headers).toEqual({ Authorization: `Bearer ${TOKEN}` });
  });

  it("runs under downloadTimeoutMs instead of the request deadline", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    respond(() => new Response("x", { status: 200 }));

    await downloadLineContent({ ...API, requestTimeoutMs: 10 }, CONTENT_PATH);
    await downloadLineContent(
      { ...API, downloadTimeoutMs: 5000, requestTimeoutMs: 10 },
      CONTENT_PATH
    );

    expect(DEFAULT_DOWNLOAD_TIMEOUT_MS).toBe(120_000);
    expect(timeout.mock.calls).toEqual([[DEFAULT_DOWNLOAD_TIMEOUT_MS], [5000]]);
  });

  it("returns an empty buffer for an empty body", async () => {
    respond(() => new Response(null, { status: 200 }));
    const result = await downloadLineContent(API, CONTENT_PATH);
    expect(result.data).toHaveLength(0);
  });

  it("accepts content up to the cap", async () => {
    const { state, stream } = trackedBody(3, 4);
    respond(() => new Response(stream, { status: 200 }));

    const result = await downloadLineContent(
      { ...API, maxDownloadBytes: 12 },
      CONTENT_PATH
    );

    expect(result.data).toHaveLength(12);
    expect(state.cancelled).toBe(false);
  });

  it("refuses a declared content-length over the cap before reading the body", async () => {
    const { state, stream } = trackedBody(10, 4);
    respond(
      () =>
        new Response(stream, {
          headers: { "content-length": "21" },
          status: 200,
        })
    );

    const error = await caught(
      downloadLineContent({ ...API, maxDownloadBytes: 20 }, CONTENT_PATH)
    );

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).adapter).toBe("line");
    expect((error as Error).message).toBe(
      `LINE content ${CONTENT_PATH} is 21 bytes, over the download limit of 20 bytes (maxDownloadBytes)`
    );
    expect(state.pulls).toBe(0);
    expect(state.cancelled).toBe(true);
  });

  it("cancels a streamed body as soon as it passes the cap", async () => {
    const { state, stream } = trackedBody(1000, 4);
    respond(() => new Response(stream, { status: 200 }));

    const error = await caught(
      downloadLineContent({ ...API, maxDownloadBytes: 10 }, CONTENT_PATH)
    );

    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toBe(
      `LINE content ${CONTENT_PATH} is larger than the download limit of 10 bytes (maxDownloadBytes)`
    );
    expect(state.cancelled).toBe(true);
    // 12 bytes crossed the cap; nothing more was asked for.
    expect(state.pulls).toBe(3);
  });

  it("does not trust content-length on a compressed response", async () => {
    const { state, stream } = trackedBody(10, 4);
    respond(
      () =>
        new Response(stream, {
          headers: { "content-encoding": "gzip", "content-length": "4" },
          status: 200,
        })
    );

    await expect(
      downloadLineContent({ ...API, maxDownloadBytes: 10 }, CONTENT_PATH)
    ).rejects.toThrow(ValidationError);
    expect(state.cancelled).toBe(true);
  });

  it("caps downloads at 100 MiB by default", async () => {
    const { state, stream } = trackedBody(1, 4);
    respond(
      () =>
        new Response(stream, {
          headers: { "content-length": String(DEFAULT_MAX_DOWNLOAD_BYTES + 1) },
          status: 200,
        })
    );

    await expect(downloadLineContent(API, CONTENT_PATH)).rejects.toThrow(
      `over the download limit of ${DEFAULT_MAX_DOWNLOAD_BYTES} bytes (maxDownloadBytes)`
    );
    expect(DEFAULT_MAX_DOWNLOAD_BYTES).toBe(100 * 1024 * 1024);
    expect(state.pulls).toBe(0);
  });

  it("lets Infinity turn the cap off", async () => {
    respond(
      () =>
        new Response("bytes", {
          headers: { "content-length": "5" },
          status: 200,
        })
    );
    const result = await downloadLineContent(
      { ...API, maxDownloadBytes: Number.POSITIVE_INFINITY },
      CONTENT_PATH
    );
    expect(result.data.toString()).toBe("bytes");
  });

  it("times out a download whose response never arrives", async () => {
    hangUntilAborted();

    const error = await caught(
      downloadLineContent({ ...API, downloadTimeoutMs: 20 }, CONTENT_PATH)
    );

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toBe(
      `Request to ${CONTENT_PATH} failed: timed out after 20 ms (downloadTimeoutMs)`
    );
  });

  it("times out a download whose body stalls", async () => {
    stallAfter("partial");

    const error = await caught(
      downloadLineContent({ ...API, downloadTimeoutMs: 20 }, CONTENT_PATH)
    );

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toBe(
      `Downloading ${CONTENT_PATH} failed: timed out after 20 ms (downloadTimeoutMs)`
    );
  });

  it("maps a body that fails in transit to NetworkError", async () => {
    fetchMock.mockImplementation(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new TypeError("terminated"));
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    });

    const error = await caught(downloadLineContent(API, CONTENT_PATH));

    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).toBe(`Downloading ${CONTENT_PATH} failed`);
  });

  it("surfaces LINE errors such as expired content", async () => {
    respond(
      () =>
        new Response(JSON.stringify({ message: "Not found" }), { status: 404 })
    );

    const error = await caught(downloadLineContent(API, CONTENT_PATH));

    expect(error).toBeInstanceOf(LineApiError);
    expect(error).toMatchObject({ path: CONTENT_PATH, status: 404 });
  });
});

describe("resolveDownloadLimits", () => {
  it("applies the defaults", () => {
    expect(resolveDownloadLimits(API)).toEqual({
      maxBytes: DEFAULT_MAX_DOWNLOAD_BYTES,
      timeoutMs: DEFAULT_DOWNLOAD_TIMEOUT_MS,
    });
  });

  it("uses configured values and replaces unusable ones", () => {
    expect(
      resolveDownloadLimits({
        ...API,
        downloadTimeoutMs: 500,
        maxDownloadBytes: 1024,
      })
    ).toEqual({ maxBytes: 1024, timeoutMs: 500 });
    expect(
      resolveDownloadLimits({
        ...API,
        downloadTimeoutMs: Number.NaN,
        maxDownloadBytes: -1,
      })
    ).toEqual({
      maxBytes: DEFAULT_MAX_DOWNLOAD_BYTES,
      timeoutMs: DEFAULT_DOWNLOAD_TIMEOUT_MS,
    });
  });
});

describe("downloadTooLargeError", () => {
  it("is a LINE ValidationError naming the cap", () => {
    const error = downloadTooLargeError("LINE message 1", 1000, 2000);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.adapter).toBe("line");
    expect(error.message).toBe(
      "LINE message 1 is 2000 bytes, over the download limit of 1000 bytes (maxDownloadBytes)"
    );
  });
});
