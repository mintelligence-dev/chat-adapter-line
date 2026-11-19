/**
 * LINE API error mapping.
 *
 * Every non-2xx Messaging API response becomes an error whose `code` follows
 * the shared `AdapterError` taxonomy, so cross-adapter handlers can branch
 * without LINE knowledge. A `429` is a {@link LineRateLimitError}, which is
 * the shared `AdapterRateLimitError`; every other status is a
 * {@link LineApiError}. Both carry LINE's request IDs and error details.
 * Transport failures are `NetworkError`s and bad input is a
 * `ValidationError`, both from `@chat-adapter/shared`.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#error-responses
 */

import {
  AdapterError,
  AdapterRateLimitError,
  NetworkError,
} from "@chat-adapter/shared";
import type { LineSentMessage } from "./types";

/** LINE's message for a spent or expired reply token. */
export const INVALID_REPLY_TOKEN_MESSAGE = "Invalid reply token";

/** Longest slice of a non-JSON response body kept in the error message. */
const MESSAGE_BODY_LIMIT = 500;

const INTEGER_STRING = /^\d+$/;

/** Shared `AdapterError.code` values this adapter emits. */
export type LineErrorCode =
  | "AUTH_FAILED"
  | "CONFLICT"
  | "NOT_FOUND"
  | "PERMISSION_DENIED"
  | "RATE_LIMITED"
  | "VALIDATION_ERROR";

/** What a non-2xx response says, in the fields both error classes carry. */
interface LineFailure {
  acceptedRequestId?: string;
  details: LineApiError["details"];
  message: string;
  providerMessage?: string;
  raw: unknown;
  requestId?: string;
  retryAfter?: number;
  sentMessages?: LineSentMessage[];
}

/**
 * Map an HTTP status onto the shared `AdapterError.code` taxonomy.
 */
function taxonomyCode(status: number): LineErrorCode | undefined {
  switch (status) {
    case 400:
      return "VALIDATION_ERROR";
    case 401:
      return "AUTH_FAILED";
    case 403:
      return "PERMISSION_DENIED";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 429:
      return "RATE_LIMITED";
    default:
      return undefined;
  }
}

function parseBody(body: string): unknown {
  if (!body) {
    return null;
  }
  try {
    return JSON.parse(body);
  } catch {
    // Keep the text body for non-JSON responses such as proxy error pages.
    return body;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read `Retry-After` as whole seconds.
 *
 * LINE does not document the header, so this stays undefined unless a proxy
 * or a future platform change sends one.
 */
function readRetryAfter(headers: Headers | undefined): number | undefined {
  const value = headers?.get("retry-after")?.trim();
  return value && INTEGER_STRING.test(value) ? Number(value) : undefined;
}

/**
 * Read a non-2xx response. Fields of the wrong type are dropped, so a
 * malformed body (from a proxy, say) still yields an error rather than a
 * `TypeError`.
 */
function readFailure(
  status: number,
  path: string,
  body: string,
  headers: Headers | undefined
): LineFailure {
  const raw = parseBody(body);
  const parsed = isObject(raw) ? raw : {};
  const providerMessage =
    typeof parsed.message === "string" ? parsed.message : undefined;
  const details = Array.isArray(parsed.details)
    ? (parsed.details.filter(isObject) as LineFailure["details"])
    : [];
  const summary =
    providerMessage ??
    (body.length > MESSAGE_BODY_LIMIT
      ? `${body.slice(0, MESSAGE_BODY_LIMIT)}…`
      : body || `status ${status}`);
  const detail = details
    .map((item) => [item.property, item.message].filter(Boolean).join(": "))
    .filter(Boolean)
    .join("; ");

  return {
    acceptedRequestId: headers?.get("x-line-accepted-request-id") ?? undefined,
    details,
    message: `${path} failed: ${status} ${summary}${detail ? ` (${detail})` : ""}`,
    providerMessage,
    raw,
    requestId: headers?.get("x-line-request-id") ?? undefined,
    retryAfter: readRetryAfter(headers),
    sentMessages: Array.isArray(parsed.sentMessages)
      ? (parsed.sentMessages as LineSentMessage[])
      : undefined,
  };
}

/**
 * A non-2xx response from the LINE Platform.
 *
 * The request layer throws it for every status except `429`, which is a
 * {@link LineRateLimitError}.
 */
export class LineApiError extends AdapterError {
  /** HTTP response status. */
  readonly status: number;
  /** Endpoint path, e.g. `/v2/bot/message/push`. */
  readonly path: string;
  /** LINE's `message`, e.g. `"Invalid reply token"`. */
  readonly providerMessage?: string;
  /** LINE's `details` array, naming the offending property when present. */
  readonly details: Array<{ message?: string; property?: string }>;
  /** `x-line-request-id`, for LINE support. */
  readonly requestId?: string;
  /**
   * `x-line-accepted-request-id`, sent with `409` when a request with the
   * same retry key was already accepted.
   */
  readonly acceptedRequestId?: string;
  /** Seconds to wait before retrying, when the response said so. */
  readonly retryAfter?: number;
  /** Messages LINE already accepted, on a `409` retry-key conflict. */
  readonly sentMessages?: LineSentMessage[];
  /** The parsed response body, or its text when it was not JSON. */
  readonly raw: unknown;

  constructor(status: number, path: string, body: string, headers?: Headers) {
    const failure = readFailure(status, path, body, headers);
    super(failure.message, "line", taxonomyCode(status));
    this.name = "LineApiError";
    this.status = status;
    this.path = path;
    this.raw = failure.raw;
    this.providerMessage = failure.providerMessage;
    this.details = failure.details;
    this.sentMessages = failure.sentMessages;
    this.requestId = failure.requestId;
    this.acceptedRequestId = failure.acceptedRequestId;
    this.retryAfter = failure.retryAfter;
  }
}

/**
 * A `429` from the LINE Platform: the request rate limit, the limit on
 * concurrent operations, or the monthly message quota — `providerMessage`
 * tells which.
 *
 * It is the shared `AdapterRateLimitError` (code `RATE_LIMITED`), so
 * cross-adapter code that checks `instanceof AdapterRateLimitError` catches
 * it, and it carries the same LINE details as {@link LineApiError}. It is
 * not a `LineApiError`: test for it with {@link isRateLimited} or
 * `instanceof LineRateLimitError`.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#rate-limits
 */
export class LineRateLimitError extends AdapterRateLimitError {
  /** HTTP response status, always `429`. */
  readonly status = 429;
  /** Endpoint path, e.g. `/v2/bot/message/push`. */
  readonly path: string;
  /**
   * LINE's `message`: `"The API rate limit has been exceeded. Try again
   * later."` for the rate limit, `"You have reached your monthly limit."`
   * once the message quota is spent.
   */
  readonly providerMessage?: string;
  /** LINE's `details` array, when present. */
  readonly details: Array<{ message?: string; property?: string }>;
  /** `x-line-request-id`, for LINE support. */
  readonly requestId?: string;
  /** `x-line-accepted-request-id`, when LINE sent one. */
  readonly acceptedRequestId?: string;
  /**
   * Seconds to wait before retrying, from `Retry-After`. LINE does not
   * document the header, so expect undefined unless a proxy sets it.
   */
  declare readonly retryAfter?: number;
  /** The parsed response body, or its text when it was not JSON. */
  readonly raw: unknown;

  constructor(path: string, body: string, headers?: Headers) {
    const failure = readFailure(429, path, body, headers);
    super("line", failure.retryAfter);
    this.name = "LineRateLimitError";
    // The shared message only says "Rate limited by line"; keep LINE's.
    this.message = failure.message;
    this.path = path;
    this.raw = failure.raw;
    this.providerMessage = failure.providerMessage;
    this.details = failure.details;
    this.requestId = failure.requestId;
    this.acceptedRequestId = failure.acceptedRequestId;
  }
}

/** True when the failure is a spent or expired reply token. */
export const isInvalidReplyToken = (error: unknown): boolean =>
  error instanceof LineApiError &&
  error.status === 400 &&
  error.providerMessage === INVALID_REPLY_TOKEN_MESSAGE;

/** True when a request with the same retry key was already accepted. */
export const isRetryKeyAccepted = (error: unknown): error is LineApiError =>
  error instanceof LineApiError && error.status === 409;

/**
 * True when LINE rate-limited the request: a {@link LineRateLimitError}, or
 * any other `AdapterRateLimitError` raised for this adapter.
 */
export const isRateLimited = (error: unknown): error is AdapterRateLimitError =>
  error instanceof AdapterRateLimitError && error.adapter === "line";

/**
 * True when the request may succeed if sent again: a 5xx or a transport
 * failure. LINE's retry guide treats every 4xx as final, `429` included.
 */
export const isRetryableLineError = (error: unknown): boolean =>
  (error instanceof LineApiError && error.status >= 500) ||
  error instanceof NetworkError;
