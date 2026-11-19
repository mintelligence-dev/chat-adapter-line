/**
 * Postback payload encoding.
 *
 * LINE caps a postback `data` string at 300 characters, which is not enough
 * for Chat SDK action IDs carrying arbitrary values. Small payloads travel
 * inline; anything longer is parked in the state adapter under a random,
 * unguessable reference, so a button click always resolves back to the exact
 * action.
 *
 * Postbacks this adapter did not encode — rich menus, LIFF apps, hand-written
 * Flex JSON — pass through with their raw `data`.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#postback-action
 * @see https://developers.line.biz/en/reference/messaging-api/#postback-event
 */

import { randomBytes } from "node:crypto";
import { ValidationError } from "@chat-adapter/shared";
import { ACTION_TEXT_LIMIT } from "./limits";
import type { LinePostbackParams, LineStateAdapter } from "./types";

/**
 * LINE's limit on postback `data`, in characters.
 *
 * LINE counts characters as UTF-16 code units, which is what `string.length`
 * measures: Thai letters, vowels, and tone marks count one each, and an emoji
 * outside the Basic Multilingual Plane counts two. The limit applies to the
 * final string, after JSON escaping.
 *
 * @see https://developers.line.biz/en/docs/messaging-api/text-character-count/
 */
export const POSTBACK_DATA_LIMIT = ACTION_TEXT_LIMIT;

/**
 * How long a parked payload stays resolvable: seven days, the lifetime Chat
 * SDK gives the callback tokens it stores in button values. A button whose
 * payload had to be parked then works exactly as long as one whose payload
 * fit inline but carries a callback token.
 */
export const PARKED_PAYLOAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Marks a payload this adapter encoded inline. */
const INLINE_PREFIX = "chat:";

/** Marks a payload parked in state; the rest of `data` is its reference. */
const REF_PREFIX = "chat-ref:";

/** Entropy behind a parked reference: 128 bits, 22 base64url characters. */
const REF_BYTES = 16;

/**
 * Shape of a reference this adapter may have issued. Earlier releases used
 * 12-character references, so older buttons still resolve. Checking the
 * shape first keeps arbitrary strings out of state keys.
 */
const REF_PATTERN = /^[\w-]{12,64}$/;

/** Action ID dispatched for a postback that carries no data. */
const EMPTY_POSTBACK_ACTION_ID = "line_postback";

/**
 * State key for a parked payload.
 *
 * @param ref - The reference after the `chat-ref:` prefix
 */
export const parkedPayloadKey = (ref: string): string => `line:postback:${ref}`;

/** Wire shape of a payload, kept terse to fit the 300-character budget. */
interface PostbackPayload {
  /** Action ID. */
  a: string;
  /** Optional action value. */
  v?: string;
}

/** Decoded postback action. */
export interface DecodedPostback {
  /**
   * Chat SDK action ID. For postbacks this adapter did not encode, and for
   * parked payloads that expired, the raw `data` string.
   */
  actionId: string;
  /**
   * True when `data` referenced a parked payload that is gone — expired, or
   * unreachable because no state adapter was available. `actionId` is then
   * the raw `data`, so the original handler does not run with a wrong value.
   */
  expired?: boolean;
  /**
   * Date/time picker or rich-menu-switch result from `event.postback.params`,
   * when one was passed in.
   */
  params?: LinePostbackParams;
  /**
   * Action value. Postbacks this adapter did not encode carry their raw
   * `data` here too. When an adapter-encoded payload has no value of its own
   * (or has expired) and the event carries a picked date or time, that pick
   * is the value — so a date picker reports `"2026-10-09"` the way other
   * platforms do.
   */
  value: string | undefined;
}

/**
 * How {@link encodePostback} fit a payload into `data`.
 *
 * - `inline` — the whole payload travels inside `data`
 * - `parked` — the payload lives in state; `data` carries a reference
 * - `value-dropped` — no state adapter to park in, so the value was dropped
 *   to keep the action ID deliverable
 */
export type PostbackEncoding = "inline" | "parked" | "value-dropped";

/** Result of {@link encodePostback}. */
export interface EncodedPostback {
  /** The `data` string for the action, within {@link POSTBACK_DATA_LIMIT}. */
  data: string;
  /** How the payload was fit into `data`. */
  encoding: PostbackEncoding;
}

/** Serialize a payload into its inline `data` form. */
function inlineData(payload: PostbackPayload): string {
  return `${INLINE_PREFIX}${JSON.stringify(payload)}`;
}

/**
 * Short, unguessable reference.
 *
 * Random rather than a counter: serverless invocations start fresh, so a
 * counter would repeat and one parked payload would overwrite another — a
 * click would then dispatch someone else's action.
 */
function newRef(): string {
  return randomBytes(REF_BYTES).toString("base64url");
}

/** Read a payload of unknown provenance, or null when it is not one of ours. */
function asPayload(raw: unknown): PostbackPayload | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const { a, v } = raw as { a?: unknown; v?: unknown };
  if (typeof a !== "string" || a.length === 0) {
    return null;
  }
  return typeof v === "string" ? { a, v } : { a };
}

/** Parse JSON, or undefined when it is malformed. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The date, time, or datetime a picker reported. */
function pickedValue(
  params: LinePostbackParams | undefined
): string | undefined {
  return params?.datetime ?? params?.date ?? params?.time;
}

/** Build a decoded action from one of this adapter's payloads. */
function fromPayload(
  payload: PostbackPayload,
  params: LinePostbackParams | undefined
): DecodedPostback {
  return {
    actionId: payload.a,
    value: payload.v ?? pickedValue(params),
    ...(params ? { params } : {}),
  };
}

/**
 * Encode an action into a postback `data` string, reporting how it fit.
 *
 * Payloads up to {@link POSTBACK_DATA_LIMIT} travel inline. Longer ones are
 * parked in `state` under {@link parkedPayloadKey} for
 * {@link PARKED_PAYLOAD_TTL_MS}. Without a state adapter the value is dropped
 * so the action ID still arrives.
 *
 * @param actionId - Chat SDK action ID
 * @param value - Optional action value
 * @param state - State adapter used to park oversized payloads
 * @throws ValidationError when the action ID is empty, or when it alone
 *   exceeds the limit and there is no state adapter to park it in
 */
export async function encodePostback(
  actionId: string,
  value: string | undefined,
  state: LineStateAdapter | null
): Promise<EncodedPostback> {
  if (actionId.length === 0) {
    // An empty ID could never be dispatched back: decoding would treat the
    // payload as foreign and report the raw JSON as the action ID.
    throw new ValidationError("line", "Action ID must not be empty");
  }

  const payload: PostbackPayload = { a: actionId };
  if (typeof value === "string") {
    payload.v = value;
  }

  const inline = inlineData(payload);
  if (inline.length <= POSTBACK_DATA_LIMIT) {
    return { data: inline, encoding: "inline" };
  }

  if (state) {
    const ref = newRef();
    await state.set(parkedPayloadKey(ref), payload, PARKED_PAYLOAD_TTL_MS);
    return { data: `${REF_PREFIX}${ref}`, encoding: "parked" };
  }

  // Never cut the JSON to fit: a truncated payload would decode as a foreign
  // postback and dispatch a nonsense action ID.
  const bare = inlineData({ a: actionId });
  if (payload.v !== undefined && bare.length <= POSTBACK_DATA_LIMIT) {
    return { data: bare, encoding: "value-dropped" };
  }

  throw new ValidationError(
    "line",
    `Action ID is too long for a LINE postback (${bare.length} of ${POSTBACK_DATA_LIMIT} characters encoded) and no state adapter is available to park it`
  );
}

/**
 * Encode an action into a postback `data` string.
 *
 * @param actionId - Chat SDK action ID
 * @param value - Optional action value
 * @param state - State adapter used to park oversized payloads
 * @returns A string within {@link POSTBACK_DATA_LIMIT}
 * @throws ValidationError when the action ID is empty, or when it alone
 *   exceeds the limit and there is no state adapter to park it in
 */
export async function encodePostbackData(
  actionId: string,
  value: string | undefined,
  state: LineStateAdapter | null
): Promise<string> {
  const { data } = await encodePostback(actionId, value, state);
  return data;
}

/**
 * Decode a postback `data` string back into an action.
 *
 * Postbacks this adapter did not encode — rich menus, LIFF, hand-written
 * payloads — pass through with the raw string as both action ID and value.
 *
 * @param data - The `postback.data` value from the webhook
 * @param state - State adapter used to resolve parked payloads
 * @param params - The `postback.params` value from the webhook, carrying a
 *   date/time picker or rich-menu-switch result
 */
export async function decodePostbackData(
  data: string | undefined,
  state: LineStateAdapter | null,
  params?: LinePostbackParams
): Promise<DecodedPostback> {
  const withParams = params ? { params } : {};

  if (!data) {
    return {
      actionId: EMPTY_POSTBACK_ACTION_ID,
      value: pickedValue(params),
      ...withParams,
    };
  }

  if (data.startsWith(REF_PREFIX)) {
    const ref = data.slice(REF_PREFIX.length);
    if (REF_PATTERN.test(ref)) {
      const payload = state
        ? asPayload(await state.get<unknown>(parkedPayloadKey(ref)))
        : null;
      if (payload) {
        return fromPayload(payload, params);
      }

      // Expired, or no state to look in: surface the raw data so handlers can
      // log it instead of receiving a silently wrong action. A date the user
      // just picked is still real, so it stays the value.
      return {
        actionId: data,
        expired: true,
        value: pickedValue(params),
        ...withParams,
      };
    }
  } else if (data.startsWith(INLINE_PREFIX)) {
    const payload = asPayload(parseJson(data.slice(INLINE_PREFIX.length)));
    if (payload) {
      return fromPayload(payload, params);
    }
  }

  // Not ours (or malformed): pass the raw data through untouched.
  return { actionId: data, value: data, ...withParams };
}
