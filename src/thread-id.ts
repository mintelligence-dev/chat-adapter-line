/**
 * LINE thread ID encoding.
 *
 * Format: `line:{botUserId}:{sourceType}:{sourceId}`
 *
 * `botUserId` is the webhook's `destination` (the bot's own user ID), so
 * threads of different LINE channels never collide. LINE IDs are opaque
 * alphanumeric strings that never contain `:`, so a plain split round-trips.
 */

import { ValidationError } from "@chat-adapter/shared";
import type { LineSource, LineSourceType, LineThreadId } from "./types";

const SOURCE_TYPES: readonly LineSourceType[] = ["user", "group", "room"];

const isSourceType = (value: string): value is LineSourceType =>
  (SOURCE_TYPES as readonly string[]).includes(value);

/** Encode platform data into a Chat SDK thread ID. */
export function encodeThreadId(data: LineThreadId): string {
  return `line:${data.botUserId}:${data.sourceType}:${data.sourceId}`;
}

/** Decode a thread ID back into platform data. */
export function decodeThreadId(threadId: string): LineThreadId {
  const parts = threadId.split(":");

  if (parts.length !== 4 || parts[0] !== "line") {
    throw new ValidationError(
      "line",
      `Invalid LINE thread ID: ${threadId} (expected line:{botUserId}:{sourceType}:{sourceId})`
    );
  }

  const [, botUserId, sourceType, sourceId] = parts as [
    string,
    string,
    string,
    string,
  ];

  if (!(botUserId && sourceId && isSourceType(sourceType))) {
    throw new ValidationError("line", `Invalid LINE thread ID: ${threadId}`);
  }

  return { botUserId, sourceId, sourceType };
}

/**
 * A LINE user ID: `U` followed by 32 lowercase hex digits. Group IDs start
 * with `C` and room IDs with `R`.
 */
export const LINE_USER_ID_PATTERN = /^U[0-9a-f]{32}$/;

/** True when `value` is shaped like a LINE user ID. */
export function isLineUserId(value: unknown): value is string {
  return typeof value === "string" && LINE_USER_ID_PATTERN.test(value);
}

/**
 * True when the thread is a 1:1 chat. Groups, multi-person rooms, and IDs
 * that are not LINE thread IDs are not.
 */
export function isDM(threadId: string): boolean {
  try {
    return decodeThreadId(threadId).sourceType === "user";
  } catch {
    return false;
  }
}

/**
 * Resolve the addressable ID for a source.
 *
 * The push API and the loading-indicator API both take this value, and it is
 * what `sourceId` holds in the thread ID.
 */
export function sourceIdOf(source: LineSource): string | null {
  switch (source.type) {
    case "group":
      return source.groupId ?? null;
    case "room":
      return source.roomId ?? null;
    default:
      return source.userId ?? null;
  }
}

/** Build a thread ID from a webhook source plus the event's `destination`. */
export function threadIdFromSource(
  botUserId: string,
  source: LineSource
): string | null {
  const sourceId = sourceIdOf(source);
  if (!sourceId) {
    return null;
  }
  return encodeThreadId({ botUserId, sourceId, sourceType: source.type });
}
