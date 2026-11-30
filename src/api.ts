/**
 * Thin Messaging API client.
 *
 * Every call goes through {@link requestLineApi}: it resolves the channel
 * access token, attaches `X-Line-Retry-Key` when asked, captures LINE's
 * request IDs, and maps failures — `429` to {@link LineRateLimitError} (the
 * shared `AdapterRateLimitError`), other non-2xx responses to
 * {@link LineApiError}, transport failures and timeouts to `NetworkError`.
 * Base URLs stay configurable so tests and proxies can point elsewhere.
 *
 * Every request carries a deadline (`requestTimeoutMs`), so a hung
 * connection cannot hold a webhook handler open. Content downloads have their
 * own, longer deadline (`downloadTimeoutMs`) and a size cap
 * (`maxDownloadBytes`): users can send files far larger than a serverless
 * function's memory, and Chat SDK fetches some attachments on its own, for
 * example text files handed to an AI model.
 */

import { NetworkError, ValidationError } from "@chat-adapter/shared";
import { LineApiError, LineRateLimitError } from "./errors";

/** Default Messaging API base URL. */
export const DEFAULT_API_URL = "https://api.line.me";

/** Default data API base URL (content downloads and rich menu images). */
export const DEFAULT_BLOB_API_URL = "https://api-data.line.me";

/** Default deadline of one Messaging API request, in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/** Default cap on one content download, in bytes (100 MiB). */
export const DEFAULT_MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;

/** Default deadline of one content download, in milliseconds. */
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 120_000;

/**
 * Longest delay a Node.js timer honors (2^31 - 1 ms, about 24.8 days). A
 * longer one fires at once, so longer deadlines are clamped to it.
 */
const MAX_TIMEOUT_MS = 2_147_483_647;

const DIGITS = /^\d+$/;

/** Connection settings shared by every request. */
export interface LineApiOptions {
  /** Messaging API base URL. */
  apiUrl: string;
  /** Data API base URL. Defaults to {@link DEFAULT_BLOB_API_URL}. */
  blobApiUrl?: string;
  /** Static channel access token. */
  channelAccessToken?: string;
  /**
   * Deadline of one content download — message content, previews, and
   * content a LIFF app hosted itself — from sending the request to reading
   * the last byte, in milliseconds. Downloads use it instead of
   * `requestTimeoutMs`. Values that are not positive numbers fall back to
   * the default.
   *
   * @default 120000
   */
  downloadTimeoutMs?: number;
  /** Per-request token provider; wins over `channelAccessToken`. */
  getChannelAccessToken?: () => Promise<string> | string;
  /**
   * Largest content download accepted, in bytes: message content, previews,
   * and content a LIFF app hosted itself. Larger content is refused before
   * the download when its size is known, otherwise as soon as the body
   * passes the cap, so it never fills memory — with a `ValidationError`, or
   * for content hosted outside LINE the `NetworkError` of
   * `downloadAttachment`. `Infinity` turns the cap off; other values that
   * are not positive numbers fall back to the default.
   *
   * @default 104857600 (100 MiB)
   */
  maxDownloadBytes?: number;
  /**
   * Deadline of every other request, from sending it to reading the whole
   * response, in milliseconds. A request that outlasts it fails with a
   * `NetworkError`. Values that are not positive numbers fall back to the
   * default.
   *
   * @default 10000
   */
  requestTimeoutMs?: number;
}

/** Per-request options. */
export interface LineRequestInit {
  /** Send to the data API instead of the Messaging API. */
  blob?: boolean;
  /** JSON body. Its presence makes the default method `POST`. */
  body?: unknown;
  /** HTTP method. Defaults to `POST` with a body, `GET` without. */
  method?: "DELETE" | "GET" | "POST" | "PUT";
  /** Query parameters; `undefined` values are skipped. */
  query?: Record<string, number | string | undefined>;
  /**
   * Binary body sent as-is with its content type — rich menu images,
   * audience files. Wins over `body`; its presence makes the default method
   * `POST`.
   */
  rawBody?: { contentType: string; data: ArrayBuffer | Blob | Uint8Array };
  /**
   * `X-Line-Retry-Key` (a UUID). Only push, multicast, narrowcast, and
   * broadcast accept one — LINE rejects it anywhere else.
   */
  retryKey?: string;
  /**
   * Deadline of this request in milliseconds, replacing
   * {@link LineApiOptions.requestTimeoutMs}.
   */
  timeoutMs?: number;
}

/** A successful response with the IDs LINE attached to it. */
export interface LineApiResult<T> {
  /** Parsed JSON body, or null for empty bodies. */
  data: T | null;
  /** `x-line-request-id`. */
  requestId?: string;
  status: number;
}

/** The size cap and deadline every content download runs under. */
export interface LineDownloadLimits {
  /** Largest download accepted, in bytes; may be `Infinity`. */
  maxBytes: number;
  /** Deadline of the whole download, in milliseconds. */
  timeoutMs: number;
}

/** A 2xx response and the deadline that still governs reading its body. */
interface SentRequest {
  response: Response;
  signal: AbortSignal;
  timeout: Deadline;
}

/** A deadline and the option that set it, for error messages. */
interface Deadline {
  ms: number;
  option: "downloadTimeoutMs" | "requestTimeoutMs" | "timeoutMs";
}

/** A positive deadline in whole milliseconds that a timer can honor. */
function toTimeoutMs(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || Number.isNaN(value) || value <= 0) {
    return fallback;
  }
  return Math.min(Math.ceil(value), MAX_TIMEOUT_MS);
}

/**
 * The download cap and deadline in effect for `options`, with defaults
 * applied and unusable values replaced by them.
 */
export function resolveDownloadLimits(
  options: LineApiOptions
): LineDownloadLimits {
  const { maxDownloadBytes } = options;
  return {
    maxBytes:
      typeof maxDownloadBytes === "number" && maxDownloadBytes > 0
        ? maxDownloadBytes
        : DEFAULT_MAX_DOWNLOAD_BYTES,
    timeoutMs: toTimeoutMs(
      options.downloadTimeoutMs,
      DEFAULT_DOWNLOAD_TIMEOUT_MS
    ),
  };
}

/**
 * The error for content over the download cap, thrown by
 * {@link downloadLineContent} and wherever a known size is checked before a
 * download, so callers can tell an oversized download from a failed one.
 *
 * @param what - What was being downloaded, e.g. `LINE message 1234`
 * @param maxBytes - The cap in effect
 * @param size - The content's size in bytes, when known
 */
export function downloadTooLargeError(
  what: string,
  maxBytes: number,
  size?: number
): ValidationError {
  const measured =
    size === undefined ? "is larger than" : `is ${size} bytes, over`;
  return new ValidationError(
    "line",
    `${what} ${measured} the download limit of ${maxBytes} bytes (maxDownloadBytes)`
  );
}

/** Resolve the channel access token for one request. */
export async function resolveAccessToken(
  options: LineApiOptions
): Promise<string> {
  const token = options.getChannelAccessToken
    ? await options.getChannelAccessToken()
    : options.channelAccessToken;

  if (!token) {
    throw new NetworkError(
      "line",
      "No LINE channel access token is configured"
    );
  }
  return token;
}

/** Build the absolute URL for a path and query. */
function buildUrl(
  options: LineApiOptions,
  path: string,
  init: LineRequestInit | undefined
): string {
  const base = init?.blob
    ? (options.blobApiUrl ?? DEFAULT_BLOB_API_URL)
    : options.apiUrl;
  const url = new URL(`${base}${path}`);
  for (const [key, value] of Object.entries(init?.query ?? {})) {
    if (value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

/** The request body: `rawBody` as-is (it wins), else `body` as JSON. */
function serializeBody(
  raw: LineRequestInit["rawBody"],
  body: unknown
): ArrayBuffer | Blob | Uint8Array | string | undefined {
  if (raw) {
    return raw.data;
  }
  return body === undefined ? undefined : JSON.stringify(body);
}

/**
 * The `NetworkError` for a request that failed in transit. A request whose
 * deadline passed says so, naming the option that sets it; the abort error
 * itself only reads "This operation was aborted".
 */
function transportError(
  failure: string,
  signal: AbortSignal,
  timeout: Deadline,
  cause: unknown
): NetworkError {
  const message = signal.aborted
    ? `${failure}: timed out after ${timeout.ms} ms (${timeout.option})`
    : failure;
  return new NetworkError(
    "line",
    message,
    cause instanceof Error ? cause : undefined
  );
}

/**
 * Send one request under its deadline and return the response once it is
 * known to be 2xx. The deadline keeps running while the caller reads the
 * body, so a body that stalls fails too.
 */
async function send(
  options: LineApiOptions,
  path: string,
  init: LineRequestInit | undefined,
  timeout: Deadline
): Promise<SentRequest> {
  const raw = init?.rawBody;
  const hasBody = raw !== undefined || init?.body !== undefined;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${await resolveAccessToken(options)}`,
  };
  if (raw) {
    headers["Content-Type"] = raw.contentType;
  } else if (hasBody) {
    headers["Content-Type"] = "application/json";
  }
  if (init?.retryKey) {
    headers["X-Line-Retry-Key"] = init.retryKey;
  }

  // Started after the token is resolved: the deadline covers LINE, not the
  // token provider.
  const signal = AbortSignal.timeout(timeout.ms);
  let response: Response;
  try {
    response = await fetch(buildUrl(options, path, init), {
      // Inside the try: a body JSON cannot encode fails as a NetworkError too.
      body: serializeBody(raw, init?.body),
      headers,
      method: init?.method ?? (hasBody ? "POST" : "GET"),
      signal,
    });
  } catch (cause) {
    throw transportError(`Request to ${path} failed`, signal, timeout, cause);
  }

  if (!response.ok) {
    let body = "";
    try {
      body = await response.text();
    } catch {
      // An unreadable error body still maps from its status.
    }
    throw response.status === 429
      ? new LineRateLimitError(path, body, response.headers)
      : new LineApiError(response.status, path, body, response.headers);
  }

  return { response, signal, timeout };
}

/** The deadline of a request: its own, else the client's, else the default. */
function requestDeadline(
  options: LineApiOptions,
  init: LineRequestInit | undefined
): Deadline {
  const own = init?.timeoutMs;
  return typeof own === "number" && own > 0
    ? { ms: toTimeoutMs(own, DEFAULT_REQUEST_TIMEOUT_MS), option: "timeoutMs" }
    : {
        ms: toTimeoutMs(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS),
        option: "requestTimeoutMs",
      };
}

/**
 * Send one request and return the raw `Response` once it is known to be 2xx.
 *
 * The request runs under `init.timeoutMs`, else `options.requestTimeoutMs`
 * (10 seconds by default), and the deadline keeps running while the body is
 * read.
 *
 * @throws LineRateLimitError when LINE answers 429
 * @throws LineApiError for other non-2xx responses
 * @throws NetworkError when the request never completed or timed out
 */
export async function sendLineRequest(
  options: LineApiOptions,
  path: string,
  init?: LineRequestInit
): Promise<Response> {
  const { response } = await send(
    options,
    path,
    init,
    requestDeadline(options, init)
  );
  return response;
}

/**
 * Call a Messaging API endpoint and parse its JSON response.
 *
 * @param options - Base URLs, credentials, and the request deadline
 * @param path - Endpoint path, e.g. `/v2/bot/message/reply`
 * @param init - Method, body, query, retry key, and deadline
 * @throws LineRateLimitError when LINE answers 429
 * @throws LineApiError for other non-2xx responses
 * @throws NetworkError when the request fails in transit, times out, or
 *   answers with a body that is not JSON
 */
export async function requestLineApi<T>(
  options: LineApiOptions,
  path: string,
  init?: LineRequestInit
): Promise<LineApiResult<T>> {
  const { response, signal, timeout } = await send(
    options,
    path,
    init,
    requestDeadline(options, init)
  );
  const requestId = response.headers.get("x-line-request-id") ?? undefined;

  let text: string;
  try {
    text = await response.text();
  } catch (cause) {
    throw transportError(
      `Reading the response from ${path} failed`,
      signal,
      timeout,
      cause
    );
  }

  if (!text) {
    return { data: null, requestId, status: response.status };
  }

  try {
    return { data: JSON.parse(text) as T, requestId, status: response.status };
  } catch (cause) {
    throw new NetworkError(
      "line",
      `${path} returned a body that is not JSON`,
      cause instanceof Error ? cause : undefined
    );
  }
}

/**
 * Call a Messaging API endpoint and return only its parsed body.
 *
 * @returns Parsed JSON response, or null for empty bodies
 */
export async function callLineApi<T>(
  options: LineApiOptions,
  path: string,
  init?: LineRequestInit
): Promise<T | null> {
  return (await requestLineApi<T>(options, path, init)).data;
}

/**
 * `content-length`, when it counts the bytes the body will hold. A
 * compressed response's header counts compressed bytes, so it is ignored.
 */
function declaredLength(response: Response): number | undefined {
  const encoding = response.headers
    .get("content-encoding")
    ?.trim()
    .toLowerCase();
  if (encoding && encoding !== "identity") {
    return undefined;
  }
  const length = response.headers.get("content-length")?.trim();
  return length && DIGITS.test(length) ? Number(length) : undefined;
}

/** Stop a body nobody will read, so its connection is released. */
async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The download already failed; a failed cancel changes nothing.
  }
}

/**
 * Read a body chunk by chunk, cancelling the transfer as soon as it passes
 * `maxBytes` so nothing past the cap is held in memory.
 */
async function readCapped(
  response: Response,
  path: string,
  maxBytes: number
): Promise<Buffer> {
  const { body } = response;
  if (!body) {
    return Buffer.alloc(0);
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  let next = await reader.read();
  while (!next.done) {
    received += next.value.byteLength;
    if (received > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // The download is refused either way.
      }
      throw downloadTooLargeError(`LINE content ${path}`, maxBytes);
    }
    chunks.push(next.value);
    next = await reader.read();
  }
  return Buffer.concat(chunks, received);
}

/**
 * Download binary content (message content, previews, rich menu images).
 *
 * The download runs under `options.downloadTimeoutMs` (two minutes by
 * default) instead of the request deadline, and is capped at
 * `options.maxDownloadBytes` (100 MiB by default): content that declares a
 * larger `content-length` is refused before its body is read, and any other
 * body is cancelled the moment it passes the cap.
 *
 * @returns The body as a Buffer plus the `content-type` LINE reported
 * @throws ValidationError when the content is larger than `maxDownloadBytes`
 * @throws LineRateLimitError when LINE answers 429
 * @throws LineApiError for other non-2xx responses, e.g. 404 for expired
 *   content
 * @throws NetworkError when the download fails in transit or times out
 */
export async function downloadLineContent(
  options: LineApiOptions,
  path: string
): Promise<{ contentType?: string; data: Buffer }> {
  const limits = resolveDownloadLimits(options);
  const { response, signal, timeout } = await send(
    options,
    path,
    { blob: true },
    { ms: limits.timeoutMs, option: "downloadTimeoutMs" }
  );
  const contentType = response.headers.get("content-type") ?? undefined;

  const declared = declaredLength(response);
  if (declared !== undefined && declared > limits.maxBytes) {
    await discardBody(response);
    throw downloadTooLargeError(
      `LINE content ${path}`,
      limits.maxBytes,
      declared
    );
  }

  try {
    return {
      contentType,
      data: await readCapped(response, path, limits.maxBytes),
    };
  } catch (cause) {
    if (cause instanceof ValidationError) {
      throw cause;
    }
    throw transportError(`Downloading ${path} failed`, signal, timeout, cause);
  }
}
