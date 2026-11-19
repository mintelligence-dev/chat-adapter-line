/**
 * Message delivery: reply token first, idempotent push, and the bulk send
 * endpoints (broadcast, multicast, narrowcast).
 *
 * LINE offers two ways into a chat. A reply spends the single-use token from
 * a webhook event and is free; a push costs message quota but works at any
 * time. {@link LineDelivery.send} spends the thread's reply token on the first
 * request and pushes the rest, since every request carries at most five
 * message objects.
 *
 * Each push and bulk request carries its own `X-Line-Retry-Key`, and retries
 * after a 5xx or a dropped connection reuse it. LINE answers `409` when an
 * earlier attempt with the key already went through, so a retry can never
 * deliver twice — and the adapter counts that `409` as success.
 *
 * A `429` is never retried here: it surfaces at once as a
 * `LineRateLimitError`, the shared `AdapterRateLimitError`, so the caller
 * decides when to try again. A reply refused with `429` on its first attempt
 * hands its token back for the next send.
 *
 * @see https://developers.line.biz/en/docs/messaging-api/retrying-api-request/
 * @see https://developers.line.biz/en/reference/messaging-api/#send-reply-message
 */

import { createHash, randomUUID } from "node:crypto";
import { NetworkError, ValidationError } from "@chat-adapter/shared";
import type { Logger } from "chat";
import { type LineApiOptions, requestLineApi } from "./api";
import {
  isInvalidReplyToken,
  isRetryableLineError,
  isRetryKeyAccepted,
} from "./errors";
import { normalizeSender } from "./format/messages";
import type { ReplyTokenStore } from "./reply-token";
import type {
  LineNarrowcastProgressResponse,
  LineOutboundMessage,
  LinePushRequest,
  LineReplyRequest,
  LineSender,
  LineSendResponse,
  LineSentMessage,
} from "./types";

// ---------------------------------------------------------------------------
// Limits (messaging-api.yml)
// ---------------------------------------------------------------------------

/** Message objects per reply, push, multicast, narrowcast, or broadcast request. */
export const MESSAGES_PER_REQUEST = 5;

/** User IDs per multicast request. */
export const MULTICAST_RECIPIENT_LIMIT = 500;

/** Aggregation unit names a multicast request may carry. */
export const AGGREGATION_UNITS_PER_REQUEST = 1;

/** Extra attempts for a push or bulk request after a 5xx or network failure. */
export const DEFAULT_PUSH_RETRIES = 2;

/** Delay before the first retry; each further retry doubles it. */
export const RETRY_BASE_DELAY_MS = 250;

/** User ID format, from `destination` in webhook.yml. */
const USER_ID_PATTERN = /^U[0-9a-f]{32}$/;

/** `customAggregationUnits` item pattern. */
const AGGREGATION_UNIT_PATTERN = /^[a-zA-Z0-9_]{1,30}$/;

/** `X-Line-Retry-Key` is a UUID in hexadecimal form. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The hex digits an RFC 4122 variant nibble (`10xx`) can take. */
const UUID_VARIANT_DIGITS = "89ab";

const REPLY_PATH = "/v2/bot/message/reply";
const PUSH_PATH = "/v2/bot/message/push";
const MULTICAST_PATH = "/v2/bot/message/multicast";
const NARROWCAST_PATH = "/v2/bot/message/narrowcast";
const BROADCAST_PATH = "/v2/bot/message/broadcast";
const NARROWCAST_PROGRESS_PATH = "/v2/bot/message/progress/narrowcast";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Options for {@link LineDelivery}. */
export interface LineDeliveryOptions {
  /** Base URLs and credentials for the Messaging API. */
  api: LineApiOptions;
  logger: Logger;
  /**
   * Generates `X-Line-Retry-Key` values.
   *
   * @default crypto.randomUUID
   */
  newRetryKey?: () => string;
  /**
   * Default for `notificationDisabled` on every send.
   *
   * @default false
   */
  notificationDisabled?: boolean;
  /**
   * Retries for push and bulk requests after a 5xx or network failure, on
   * top of the first attempt.
   *
   * @default 2
   */
  pushRetries?: number;
  /** Where webhook reply tokens wait for the first send to their thread. */
  replyTokens: ReplyTokenStore;
  /** Display name and icon for messages that set no `sender` of their own. */
  sender?: LineSender;
  /** Waits between retries. Injectable so tests run without real delays. */
  sleep?: (ms: number) => Promise<void>;
}

/** Per-call options for {@link LineDelivery.send}. */
export interface LineSendOptions {
  /** Deliver without a notification sound. Defaults to the instance setting. */
  notificationDisabled?: boolean;
  /**
   * Idempotency key (a UUID) for the whole send, for callers that may run
   * the same send twice — a retried workflow step or queue job. Every batch
   * is pushed under a key derived from it, so a repeat within LINE's 24-hour
   * retry-key window is acknowledged by LINE (`409`) instead of delivered
   * again. Implies `useReplyToken: false`: a reply cannot carry a retry key,
   * so a repeated send could not be recognised.
   */
  retryKey?: string;
  /**
   * Set to `false` to push every batch and leave the thread's reply token for
   * a later send.
   *
   * @default true
   */
  useReplyToken?: boolean;
}

/** What {@link LineDelivery.send} delivered. */
export interface LineDeliveryResult {
  /** Push requests made. Unlike replies, pushes count toward the message quota. */
  pushCount: number;
  /**
   * `x-line-request-id` of each request that delivered messages; for a
   * `409`, the ID of the earlier request LINE had already accepted.
   */
  requestIds: string[];
  /**
   * IDs and quote tokens LINE assigned, in send order.
   *
   * Can be shorter than the messages sent: a reply presumed delivered after
   * an ambiguous failure, or a `409` without a body, reports no IDs.
   */
  sentMessages: LineSentMessage[];
  /** True when the first batch went out as a free reply. */
  usedReplyToken: boolean;
}

/** One accepted broadcast, multicast, or narrowcast request. */
export interface LineBulkRequest {
  /**
   * True when LINE answered `409`: a request with this retry key had already
   * been accepted, so nothing was sent twice.
   */
  alreadyAccepted: boolean;
  /**
   * `x-line-request-id` of the accepted request (on a `409`, the earlier one).
   * Narrowcast progress is looked up by this ID. LINE sends it on every
   * response, so it is only absent when a proxy strips the header.
   */
  requestId?: string;
  /**
   * `X-Line-Retry-Key` the request carried. Sending the same request again
   * with this key within 24 hours cannot deliver twice.
   */
  retryKey: string;
}

/** Options for {@link LineDelivery.broadcast}. */
export interface LineBroadcastOptions {
  /** Deliver without a notification sound. Defaults to the instance setting. */
  notificationDisabled?: boolean;
  /** `X-Line-Retry-Key` (a UUID). Generated when omitted. */
  retryKey?: string;
}

/** Options for {@link LineDelivery.multicast}. */
export interface LineMulticastOptions {
  /**
   * Aggregation unit name for unit-based statistics: at most one name of
   * 1–30 characters from `a-z`, `A-Z`, `0-9`, and `_`.
   */
  customAggregationUnits?: string[];
  /** Deliver without a notification sound. Defaults to the instance setting. */
  notificationDisabled?: boolean;
  /**
   * `X-Line-Retry-Key` (a UUID). Only accepted when every recipient fits one
   * request ({@link MULTICAST_RECIPIENT_LIMIT}); larger sends get a fresh key
   * per request. Generated when omitted.
   */
  retryKey?: string;
}

/** What {@link LineDelivery.multicast} sent. */
export interface LineMulticastResult {
  /** Distinct user IDs the messages went to. */
  recipientCount: number;
  /** One entry per request, in recipient order. */
  requests: LineBulkRequest[];
}

/** Age boundary for a narrowcast demographic filter. */
export type LineAgeDemographic =
  | "age_15"
  | "age_20"
  | "age_25"
  | "age_30"
  | "age_35"
  | "age_40"
  | "age_45"
  | "age_50"
  | "age_55"
  | "age_60"
  | "age_65"
  | "age_70";

/** Friendship-length boundary for a narrowcast demographic filter. */
export type LineSubscriptionPeriodDemographic =
  | "day_7"
  | "day_30"
  | "day_90"
  | "day_180"
  | "day_365";

/**
 * Who a narrowcast goes to: an audience, the recipients of an earlier
 * narrowcast (`redelivery`), or a logical combination of those.
 */
export type LineNarrowcastRecipient =
  | { audienceGroupId: number; type: "audience" }
  | { requestId: string; type: "redelivery" }
  | {
      and?: LineNarrowcastRecipient[];
      not?: LineNarrowcastRecipient;
      or?: LineNarrowcastRecipient[];
      type: "operator";
    };

/** Demographic condition for a narrowcast, or a logical combination of them. */
export type LineDemographicFilter =
  | { gte?: LineAgeDemographic; lt?: LineAgeDemographic; type: "age" }
  | { oneOf: Array<"android" | "ios">; type: "appType" }
  | {
      /** Area codes such as `jp_13` or `th_01`, as listed in the API reference. */
      oneOf: string[];
      type: "area";
    }
  | { oneOf: Array<"female" | "male">; type: "gender" }
  | {
      and?: LineDemographicFilter[];
      not?: LineDemographicFilter;
      or?: LineDemographicFilter[];
      type: "operator";
    }
  | {
      gte?: LineSubscriptionPeriodDemographic;
      lt?: LineSubscriptionPeriodDemographic;
      type: "subscriptionPeriod";
    };

/** `filter` of a narrowcast request. */
export interface LineNarrowcastFilter {
  demographic?: LineDemographicFilter;
}

/** `limit` of a narrowcast request. */
export interface LineNarrowcastLimit {
  /**
   * Cancel rather than deliver to only part of the audience. Only valid
   * together with `upToRemainingQuota`.
   */
  forbidPartialDelivery?: boolean;
  /** Most recipients, chosen at random. At least 1. */
  max?: number;
  /** Send to as many recipients as the remaining quota allows, chosen at random. */
  upToRemainingQuota?: boolean;
}

/** Options for {@link LineDelivery.narrowcast}. */
export interface LineNarrowcastOptions {
  /** Demographic filter. Omit together with `recipient` to reach every friend. */
  filter?: LineNarrowcastFilter;
  /** Caps on the number of recipients. */
  limit?: LineNarrowcastLimit;
  /** Deliver without a notification sound. Defaults to the instance setting. */
  notificationDisabled?: boolean;
  /** Audience or redelivery target. */
  recipient?: LineNarrowcastRecipient;
  /** `X-Line-Retry-Key` (a UUID). Generated when omitted. */
  retryKey?: string;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** Messages one request delivered and the ID LINE gave that request. */
interface SentBatch {
  requestId?: string;
  sentMessages: LineSentMessage[];
}

/** Outcome of a request sent with a retry key. */
interface IdempotentOutcome<T> {
  alreadyAccepted: boolean;
  data: T | null;
  requestId?: string;
  /** Messages a `409` body reported; empty when it carried none. */
  sentMessages: LineSentMessage[];
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Split a list into consecutive slices of at most `size` items. */
function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

/** `notificationDisabled` only when set, keeping request bodies minimal. */
function notificationFlag(disabled: boolean): { notificationDisabled?: true } {
  return disabled ? { notificationDisabled: true } : {};
}

/** Bulk endpoints take 1–5 messages and are not split into batches. */
function assertBulkMessages(
  endpoint: string,
  messages: readonly LineOutboundMessage[]
): void {
  if (messages.length === 0) {
    throw new ValidationError(
      "line",
      `Cannot ${endpoint} an empty message list`
    );
  }
  if (messages.length > MESSAGES_PER_REQUEST) {
    throw new ValidationError(
      "line",
      `A ${endpoint} carries at most ${MESSAGES_PER_REQUEST} messages, got ${messages.length}`
    );
  }
}

/**
 * Retry key for one batch of a caller-keyed send.
 *
 * A single batch uses the caller's key as-is. Several batches each need a
 * distinct key (one key names one request), derived deterministically so a
 * repeated send produces the same keys: a SHA-256 of the caller's key and
 * the batch index, formatted as a version-5-style UUID.
 */
export function batchRetryKey(
  retryKey: string,
  index: number,
  batches: number
): string {
  if (batches <= 1) {
    return retryKey;
  }
  const hex = createHash("sha256")
    .update(`${retryKey.toLowerCase()}:${index}`)
    .digest("hex");
  // The hash supplies the nibble's low two bits; the variant fixes the top two.
  const variant = UUID_VARIANT_DIGITS.charAt(
    Number.parseInt(hex.charAt(16), 16) % UUID_VARIANT_DIGITS.length
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

/** A caller-supplied retry key must be a UUID, as LINE requires. */
function assertRetryKey(retryKey: string): void {
  if (!UUID_PATTERN.test(retryKey)) {
    throw new ValidationError(
      "line",
      `retryKey must be a UUID such as 123e4567-e89b-12d3-a456-426614174000, got "${retryKey}"`
    );
  }
}

/**
 * Validate multicast recipients and drop repeats.
 *
 * Multicast only reaches users — LINE rejects group and room IDs there. A
 * user listed twice could otherwise land in two requests and get the message
 * twice.
 */
function uniqueUserIds(userIds: readonly string[]): string[] {
  if (userIds.length === 0) {
    throw new ValidationError("line", "Cannot multicast to an empty user list");
  }
  const unique = new Set<string>();
  for (const [index, userId] of userIds.entries()) {
    if (!USER_ID_PATTERN.test(userId)) {
      throw new ValidationError(
        "line",
        `userIds[${index}] is not a LINE user ID (U followed by 32 hex digits); multicast cannot reach groups or rooms: "${userId}"`
      );
    }
    unique.add(userId);
  }
  return [...unique];
}

/** Validate aggregation unit names against the multicast schema. */
function assertAggregationUnits(units: readonly string[] | undefined): void {
  if (!units) {
    return;
  }
  if (units.length > AGGREGATION_UNITS_PER_REQUEST) {
    throw new ValidationError(
      "line",
      `customAggregationUnits takes at most ${AGGREGATION_UNITS_PER_REQUEST} unit name, got ${units.length}`
    );
  }
  for (const unit of units) {
    if (!AGGREGATION_UNIT_PATTERN.test(unit)) {
      throw new ValidationError(
        "line",
        `Aggregation unit names are 1–30 characters of a-z, A-Z, 0-9, and _, got "${unit}"`
      );
    }
  }
}

/** Validate a narrowcast `limit` against its schema. */
function assertNarrowcastLimit(limit: LineNarrowcastLimit | undefined): void {
  if (!limit) {
    return;
  }
  if (
    limit.max !== undefined &&
    (!Number.isInteger(limit.max) || limit.max < 1)
  ) {
    throw new ValidationError(
      "line",
      `limit.max must be a positive integer, got ${limit.max}`
    );
  }
  if (limit.forbidPartialDelivery && !limit.upToRemainingQuota) {
    throw new ValidationError(
      "line",
      "limit.forbidPartialDelivery can only be set together with limit.upToRemainingQuota"
    );
  }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

/**
 * Sends LINE messages: reply token first, idempotent pushes, and the
 * broadcast, multicast, and narrowcast endpoints.
 */
export class LineDelivery {
  protected readonly api: LineApiOptions;
  protected readonly logger: Logger;
  protected readonly newRetryKey: () => string;
  protected readonly notificationDisabled: boolean;
  protected readonly pushRetries: number;
  protected readonly replyTokens: ReplyTokenStore;
  protected readonly sender?: LineSender;
  protected readonly sleep: (ms: number) => Promise<void>;

  /**
   * @throws ValidationError when `pushRetries` is not a non-negative integer
   *   or the default `sender` breaks LINE's field limits
   */
  constructor(options: LineDeliveryOptions) {
    const pushRetries = options.pushRetries ?? DEFAULT_PUSH_RETRIES;
    if (!Number.isInteger(pushRetries) || pushRetries < 0) {
      throw new ValidationError(
        "line",
        `pushRetries must be a non-negative integer, got ${options.pushRetries}`
      );
    }
    this.api = options.api;
    this.logger = options.logger;
    this.newRetryKey = options.newRetryKey ?? randomUUID;
    this.notificationDisabled = options.notificationDisabled ?? false;
    this.pushRetries = pushRetries;
    this.replyTokens = options.replyTokens;
    // Validated and encoded once, with the same rules as per-message senders.
    this.sender = options.sender ? normalizeSender(options.sender) : undefined;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * Deliver messages to a thread, five per request.
   *
   * The first request spends the thread's reply token when one is pending;
   * the rest go out as pushes, each with its own retry key. Requests are sent
   * one after another so the chat shows the messages in order.
   *
   * @param threadId - Thread whose reply token may be spent
   * @param to - Push target: the user, group, or room ID behind the thread
   * @param messages - Messages to deliver, in order
   * @throws ValidationError when there is nothing to send
   * @throws LineRateLimitError, LineApiError, or NetworkError when a request
   *   fails for good; batches before the failing one have already been
   *   delivered
   */
  async send(
    threadId: string,
    to: string,
    messages: LineOutboundMessage[],
    options: LineSendOptions = {}
  ): Promise<LineDeliveryResult> {
    if (messages.length === 0) {
      throw new ValidationError("line", "Cannot send an empty message list");
    }
    if (!to) {
      throw new ValidationError(
        "line",
        "A push target (user, group, or room ID) is required"
      );
    }

    const notificationDisabled =
      options.notificationDisabled ?? this.notificationDisabled;
    const batches = chunk(this.withSender(messages), MESSAGES_PER_REQUEST);
    const result: LineDeliveryResult = {
      pushCount: 0,
      requestIds: [],
      sentMessages: [],
      usedReplyToken: false,
    };

    if (options.retryKey !== undefined) {
      assertRetryKey(options.retryKey);
    }
    let replyToken =
      options.useReplyToken === false || options.retryKey !== undefined
        ? null
        : await this.takeReplyToken(threadId);

    for (const [index, batch] of batches.entries()) {
      try {
        if (replyToken) {
          const token = replyToken;
          // A token is single use: only the first batch can reply.
          replyToken = null;
          const replied = await this.reply(
            threadId,
            token,
            batch,
            notificationDisabled
          );
          if (replied) {
            this.record(result, replied);
            result.usedReplyToken = true;
            continue;
          }
        }

        this.record(
          result,
          await this.push(
            to,
            batch,
            notificationDisabled,
            options.retryKey === undefined
              ? undefined
              : batchRetryKey(options.retryKey, index, batches.length)
          )
        );
        result.pushCount += 1;
      } catch (error) {
        if (index > 0) {
          this.logger.warn(
            "LINE delivery failed after earlier batches went out",
            {
              delivered: index * MESSAGES_PER_REQUEST,
              error: describeError(error),
              requestIds: result.requestIds,
              threadId,
              total: messages.length,
            }
          );
        }
        throw error;
      }
    }

    this.logger.debug("LINE messages delivered", {
      messages: messages.length,
      pushes: result.pushCount,
      replied: result.usedReplyToken,
      threadId,
    });
    return result;
  }

  /**
   * Send messages to every friend of the bot.
   *
   * @throws ValidationError for an empty or oversized message list, or a
   *   retry key that is not a UUID
   */
  async broadcast(
    messages: LineOutboundMessage[],
    options: LineBroadcastOptions = {}
  ): Promise<LineBulkRequest> {
    assertBulkMessages("broadcast", messages);
    const retryKey = this.retryKeyFor(options.retryKey);

    const outcome = await this.sendIdempotent(
      BROADCAST_PATH,
      {
        messages: this.withSender(messages),
        ...notificationFlag(
          options.notificationDisabled ?? this.notificationDisabled
        ),
      },
      retryKey
    );

    return {
      alreadyAccepted: outcome.alreadyAccepted,
      requestId: outcome.requestId,
      retryKey,
    };
  }

  /**
   * Send messages to a list of users.
   *
   * Recipients beyond {@link MULTICAST_RECIPIENT_LIMIT} are split across
   * several requests, sent in order, each with its own retry key. Repeated
   * user IDs are sent to once.
   *
   * @throws ValidationError for bad messages, user IDs, aggregation units, or
   *   retry key — including a `retryKey` when the recipients need more than
   *   one request, since one key cannot cover several requests
   * @throws LineRateLimitError, LineApiError, or NetworkError when a request
   *   fails for good; requests before the failing one have already been
   *   delivered
   */
  async multicast(
    userIds: string[],
    messages: LineOutboundMessage[],
    options: LineMulticastOptions = {}
  ): Promise<LineMulticastResult> {
    assertBulkMessages("multicast", messages);
    const recipients = uniqueUserIds(userIds);
    assertAggregationUnits(options.customAggregationUnits);

    const groups = chunk(recipients, MULTICAST_RECIPIENT_LIMIT);
    if (options.retryKey !== undefined) {
      assertRetryKey(options.retryKey);
      if (groups.length > 1) {
        // LINE would answer every request after the first with 409 and
        // deliver none of them.
        throw new ValidationError(
          "line",
          `retryKey covers a single request, but ${recipients.length} recipients need ${groups.length} multicast requests of up to ${MULTICAST_RECIPIENT_LIMIT}; omit retryKey to get one key per request`
        );
      }
    }

    const units = options.customAggregationUnits;
    const shared = {
      ...(units && units.length > 0 ? { customAggregationUnits: units } : {}),
      messages: this.withSender(messages),
      ...notificationFlag(
        options.notificationDisabled ?? this.notificationDisabled
      ),
    };

    const requests: LineBulkRequest[] = [];
    for (const [index, to] of groups.entries()) {
      const retryKey = options.retryKey ?? this.newRetryKey();
      try {
        const outcome = await this.sendIdempotent(
          MULTICAST_PATH,
          { ...shared, to },
          retryKey
        );
        requests.push({
          alreadyAccepted: outcome.alreadyAccepted,
          requestId: outcome.requestId,
          retryKey,
        });
      } catch (error) {
        if (index > 0) {
          this.logger.warn(
            "LINE multicast failed after earlier requests went out",
            {
              delivered: index * MULTICAST_RECIPIENT_LIMIT,
              error: describeError(error),
              requests,
              total: recipients.length,
            }
          );
        }
        throw error;
      }
    }

    return { recipientCount: recipients.length, requests };
  }

  /**
   * Send messages to an audience, a demographic slice, or every friend.
   *
   * LINE accepts the request and delivers in the background; pass the
   * returned `requestId` to {@link getNarrowcastProgress} to follow it.
   *
   * @throws ValidationError for bad messages, limit, or retry key
   */
  async narrowcast(
    messages: LineOutboundMessage[],
    options: LineNarrowcastOptions = {}
  ): Promise<LineBulkRequest> {
    assertBulkMessages("narrowcast", messages);
    assertNarrowcastLimit(options.limit);
    const retryKey = this.retryKeyFor(options.retryKey);

    const outcome = await this.sendIdempotent(
      NARROWCAST_PATH,
      {
        ...(options.filter ? { filter: options.filter } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
        messages: this.withSender(messages),
        ...notificationFlag(
          options.notificationDisabled ?? this.notificationDisabled
        ),
        ...(options.recipient ? { recipient: options.recipient } : {}),
      },
      retryKey
    );

    return {
      alreadyAccepted: outcome.alreadyAccepted,
      requestId: outcome.requestId,
      retryKey,
    };
  }

  /**
   * Look up how far a narrowcast has got.
   *
   * @param requestId - `requestId` returned by {@link narrowcast}
   * @throws ValidationError when `requestId` is empty
   */
  async getNarrowcastProgress(
    requestId: string
  ): Promise<LineNarrowcastProgressResponse> {
    if (!requestId) {
      throw new ValidationError(
        "line",
        "A narrowcast request ID is required to look up progress"
      );
    }

    // A GET is safe to repeat, and LINE rejects retry keys outside the four
    // send endpoints, so this retries without one.
    const { data } = await this.withRetries(NARROWCAST_PROGRESS_PATH, () =>
      requestLineApi<LineNarrowcastProgressResponse>(
        this.api,
        NARROWCAST_PROGRESS_PATH,
        { query: { requestId } }
      )
    );
    if (!data) {
      throw new NetworkError(
        "line",
        `${NARROWCAST_PROGRESS_PATH} returned an empty body`
      );
    }
    return data;
  }

  /**
   * Reply with a token, retrying once after a 5xx or network failure.
   *
   * @returns What the reply delivered, or null when LINE rejected the token
   *   as spent or expired and the batch still needs a push
   */
  protected async reply(
    threadId: string,
    replyToken: string,
    messages: LineOutboundMessage[],
    notificationDisabled: boolean
  ): Promise<SentBatch | null> {
    const body: LineReplyRequest = {
      messages,
      replyToken,
      ...notificationFlag(notificationDisabled),
    };

    try {
      return await this.postReply(body);
    } catch (error) {
      if (isInvalidReplyToken(error)) {
        this.logger.debug(
          "LINE reply token spent or expired; pushing instead",
          {
            threadId,
          }
        );
        return null;
      }
      if (!isRetryableLineError(error)) {
        // A 4xx — rate limit included — means LINE turned the request away
        // without consuming the token, so a later send can still use it.
        await this.restoreReplyToken(threadId, replyToken);
        throw error;
      }
      this.logger.debug(
        "LINE reply failed; retrying once with the same token",
        {
          error: describeError(error),
          threadId,
        }
      );
    }

    await this.sleep(RETRY_BASE_DELAY_MS);

    try {
      return await this.postReply(body);
    } catch (error) {
      if (isInvalidReplyToken(error)) {
        // The token was accepted moments ago, so the first attempt most
        // likely reached LINE and spent it. Pushing now would show the same
        // messages twice; a missing reply is the lesser failure.
        this.logger.warn(
          "LINE reply outcome unknown: the first attempt failed and the retry found the token spent; treating the batch as delivered",
          { messages: messages.length, threadId }
        );
        return { sentMessages: [] };
      }
      // After a 5xx it is unknown whether LINE spent the token, so it is not
      // handed back.
      throw error;
    }
  }

  /** One reply request. */
  protected async postReply(body: LineReplyRequest): Promise<SentBatch> {
    // No retry key: the reply endpoint rejects one, and the token itself is
    // single use.
    const { data, requestId } = await requestLineApi<LineSendResponse>(
      this.api,
      REPLY_PATH,
      { body }
    );
    return { requestId, sentMessages: data?.sentMessages ?? [] };
  }

  /**
   * Push one batch, retrying transient failures under one retry key — the
   * caller's, or a fresh one.
   */
  protected async push(
    to: string,
    messages: LineOutboundMessage[],
    notificationDisabled: boolean,
    retryKey?: string
  ): Promise<SentBatch> {
    const body: LinePushRequest = {
      messages,
      to,
      ...notificationFlag(notificationDisabled),
    };
    const outcome = await this.sendIdempotent<LineSendResponse>(
      PUSH_PATH,
      body,
      retryKey ?? this.newRetryKey()
    );
    return {
      requestId: outcome.requestId,
      sentMessages: outcome.alreadyAccepted
        ? outcome.sentMessages
        : (outcome.data?.sentMessages ?? []),
    };
  }

  /**
   * POST with an `X-Line-Retry-Key`, retrying 5xx and network failures with
   * the same key.
   *
   * A `409` means an earlier request with this key was already accepted —
   * typically the attempt whose response got lost — so it counts as success.
   */
  protected sendIdempotent<T>(
    path: string,
    body: unknown,
    retryKey: string
  ): Promise<IdempotentOutcome<T>> {
    return this.withRetries<IdempotentOutcome<T>>(path, async () => {
      try {
        const { data, requestId } = await requestLineApi<T>(this.api, path, {
          body,
          retryKey,
        });
        return { alreadyAccepted: false, data, requestId, sentMessages: [] };
      } catch (error) {
        if (!isRetryKeyAccepted(error)) {
          throw error;
        }
        this.logger.debug("LINE had already accepted this retry key", {
          acceptedRequestId: error.acceptedRequestId,
          path,
        });
        return {
          alreadyAccepted: true,
          data: null,
          requestId: error.acceptedRequestId,
          sentMessages: error.sentMessages ?? [],
        };
      }
    });
  }

  /**
   * Run a request, retrying 5xx and network failures up to `pushRetries`
   * times with exponential backoff.
   *
   * Every 4xx is final, `429` included: retrying a rate-limited request
   * immediately only burns attempts.
   */
  protected async withRetries<T>(
    path: string,
    attempt: () => Promise<T>
  ): Promise<T> {
    for (let retry = 0; ; retry += 1) {
      try {
        return await attempt();
      } catch (error) {
        if (!isRetryableLineError(error) || retry >= this.pushRetries) {
          throw error;
        }
        const delayMs = RETRY_BASE_DELAY_MS * 2 ** retry;
        this.logger.debug("LINE request failed; retrying", {
          delayMs,
          error: describeError(error),
          path,
          retry: retry + 1,
        });
        await this.sleep(delayMs);
      }
    }
  }

  /**
   * Take the thread's reply token without letting a state outage block the
   * send — a push still works without it.
   */
  protected async takeReplyToken(threadId: string): Promise<string | null> {
    try {
      return await this.replyTokens.take(threadId);
    } catch (error) {
      this.logger.warn("LINE reply token lookup failed; pushing instead", {
        error: describeError(error),
        threadId,
      });
      return null;
    }
  }

  /**
   * Hand a reply token back after a rejected send. A failure here only costs
   * a push later, so it is logged instead of masking the send error.
   */
  protected async restoreReplyToken(
    threadId: string,
    replyToken: string
  ): Promise<void> {
    try {
      await this.replyTokens.restore(threadId, replyToken);
    } catch (error) {
      this.logger.warn("LINE reply token could not be restored", {
        error: describeError(error),
        threadId,
      });
    }
  }

  /** Apply the default sender to messages that set none, without mutating them. */
  protected withSender(messages: LineOutboundMessage[]): LineOutboundMessage[] {
    const sender = this.sender;
    if (!sender) {
      return messages;
    }
    return messages.map((message) =>
      message.sender ? message : { ...message, sender }
    );
  }

  /** The caller's retry key once validated, or a fresh one. */
  protected retryKeyFor(retryKey: string | undefined): string {
    if (retryKey === undefined) {
      return this.newRetryKey();
    }
    assertRetryKey(retryKey);
    return retryKey;
  }

  /** Append one request's outcome to the running result. */
  protected record(result: LineDeliveryResult, batch: SentBatch): void {
    result.sentMessages.push(...batch.sentMessages);
    if (batch.requestId) {
      result.requestIds.push(batch.requestId);
    }
  }
}
