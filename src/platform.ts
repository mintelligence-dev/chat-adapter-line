/**
 * LINE platform and management APIs, and the author profile cache.
 *
 * These cover what a bot does outside the send path: profile and group
 * lookups, leaving chats, the loading animation, read receipts, account
 * linking, quota, follower and member listings, message validation, rich menu
 * links, and webhook diagnostics. Every function takes {@link LineApiOptions}
 * first, so it works with or without an adapter instance.
 *
 * Requests go through `src/api.ts`: a `429` is a `LineRateLimitError` (the
 * shared `AdapterRateLimitError`), any other non-2xx response a
 * `LineApiError`, and a transport failure a `NetworkError`. Lookups where
 * LINE uses 404 as an ordinary answer ("no rich menu linked", "this user
 * blocked the bot") return null instead.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/
 */

import { NetworkError, ValidationError } from "@chat-adapter/shared";
import type { Logger } from "chat";
import { callLineApi, type LineApiOptions, type LineRequestInit } from "./api";
import { LineApiError } from "./errors";
import type {
  LineBotInfoResponse,
  LineGroupSummaryResponse,
  LineLinkTokenResponse,
  LineMemberCountResponse,
  LineMemberProfileResponse,
  LineMessageQuotaResponse,
  LineOutboundMessage,
  LineProfileResponse,
  LineQuotaConsumptionResponse,
  LineRichMenuIdResponse,
  LineSource,
  LineStateAdapter,
  LineUserIdsPage,
} from "./types";

// ---------------------------------------------------------------------------
// Limits (messaging-api.yml and the Messaging API reference)
// ---------------------------------------------------------------------------

/** Shortest loading animation LINE accepts, in seconds. */
export const LOADING_SECONDS_MIN = 5;

/** Longest loading animation LINE accepts, in seconds. */
export const LOADING_SECONDS_MAX = 60;

/** Loading animation length LINE uses when none is given, in seconds. */
export const DEFAULT_LOADING_SECONDS = 20;

/** LINE accepts loading animation lengths in steps of this many seconds. */
const LOADING_SECONDS_STEP = 5;

/** Most user IDs one `GET /v2/bot/followers/ids` page may return. */
export const FOLLOWER_IDS_PAGE_LIMIT = 1000;

/** Most user IDs one bulk rich menu link or unlink request accepts. */
export const RICH_MENU_BULK_LIMIT = 500;

/** Longest webhook URL LINE accepts. */
const WEBHOOK_URL_LIMIT = 500;

// ---------------------------------------------------------------------------
// Types not covered by src/types.ts
// ---------------------------------------------------------------------------

/** Chats that have members: group chats and multi-person chats (rooms). */
export type LineGroupOrRoomType = "group" | "room";

/**
 * `GET /v2/bot/group/{groupId}/members/ids` (and room) page.
 *
 * Unlike the follower list, LINE names this array `memberIds`.
 */
export interface LineMemberIdsPage {
  /** Up to 100 member user IDs. */
  memberIds: string[];
  /** Continuation token; absent on the last page. */
  next?: string;
}

/** This month's message quota and usage. */
export interface LineMessageQuota {
  /** Monthly target limit; present when `type` is `limited`. */
  limit?: number;
  /** Messages left this month, never negative; present with `limit`. */
  remaining?: number;
  /** `limited` when a monthly target limit is set, `none` otherwise. */
  type: "limited" | "none";
  /**
   * Messages sent this month, including those sent from LINE Official
   * Account Manager. LINE documents the figure as approximate.
   */
  used: number;
}

/** Send endpoints LINE can validate message objects for. */
export type LineMessageValidationKind =
  | "broadcast"
  | "multicast"
  | "narrowcast"
  | "push"
  | "reply";

/** `GET /v2/bot/channel/webhook/endpoint` response. */
export interface LineWebhookEndpointResponse {
  /** Whether LINE delivers webhook events to the URL. */
  active: boolean;
  /** Configured webhook URL. */
  endpoint: string;
}

/** `POST /v2/bot/channel/webhook/test` response. */
export interface LineWebhookTestResponse {
  /** Details of the response, e.g. `"200"`. */
  detail: string;
  /** Reason for the response, e.g. `"OK"`. */
  reason: string;
  /**
   * Status the webhook answered with; zero or negative when it never
   * answered.
   */
  statusCode: number;
  /** Whether the LINE Platform reached the webhook. */
  success?: boolean;
  /** When the test ran (ISO 8601). */
  timestamp: string;
}

/** Display name and picture of a message author. */
export interface LineAuthorProfile {
  displayName: string;
  /** HTTPS profile image URL; absent when the user has none. */
  pictureUrl?: string;
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

const VALIDATION_KINDS: ReadonlySet<string> =
  new Set<LineMessageValidationKind>([
    "broadcast",
    "multicast",
    "narrowcast",
    "push",
    "reply",
  ]);

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Check an ID before it is placed in a URL path.
 *
 * An empty ID would collapse the path onto a different endpoint, and
 * `encodeURIComponent` leaves dots alone, so a lone `.` or `..` would be
 * resolved against the path by URL parsing.
 */
function requireId(value: string, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ValidationError("line", `${name} is required`);
  }
  if (value === "." || value === "..") {
    throw new ValidationError("line", `${name} "${value}" is not a valid ID`);
  }
  return value;
}

/**
 * Encode an ID as one URL path segment, so no ID (they arrive from webhooks
 * and app code alike) can change which endpoint a request reaches.
 */
function pathSegment(value: string, name: string): string {
  return encodeURIComponent(requireId(value, name));
}

/** Base path of a group chat or multi-person chat. */
function chatPath(sourceType: LineGroupOrRoomType, sourceId: string): string {
  if (sourceType === "group") {
    return `/v2/bot/group/${pathSegment(sourceId, "groupId")}`;
  }
  if (sourceType === "room") {
    return `/v2/bot/room/${pathSegment(sourceId, "roomId")}`;
  }
  // Thread IDs also decode to "user", which has no member or leave APIs.
  throw new ValidationError(
    "line",
    `Expected a "group" or "room" source type, got "${String(sourceType)}"`
  );
}

/**
 * Call an endpoint whose success response always carries a JSON body.
 *
 * @throws NetworkError when LINE answers 2xx with an empty body
 */
async function callJson<T>(
  api: LineApiOptions,
  path: string,
  init?: LineRequestInit
): Promise<T> {
  const data = await callLineApi<T>(api, path, init);
  if (data === null) {
    throw new NetworkError("line", `${path} returned an empty body`);
  }
  return data;
}

/** Resolve to null when LINE answers 404, its way of saying "none". */
async function nullOnNotFound<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof LineApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Groups, rooms, and the bot itself
// ---------------------------------------------------------------------------

/**
 * Get a group chat's name and icon.
 *
 * Multi-person chats (rooms) have no summary endpoint.
 *
 * @throws LineApiError with code `NOT_FOUND` when the bot is not in the group
 */
export async function getGroupSummary(
  api: LineApiOptions,
  groupId: string
): Promise<LineGroupSummaryResponse> {
  return await callJson<LineGroupSummaryResponse>(
    api,
    `${chatPath("group", groupId)}/summary`
  );
}

/**
 * Count the members of a group chat or multi-person chat.
 *
 * @returns The member count, which excludes the bot itself
 * @throws LineApiError with code `NOT_FOUND` when the bot is not in the chat
 */
export async function getMemberCount(
  api: LineApiOptions,
  sourceType: LineGroupOrRoomType,
  sourceId: string
): Promise<number> {
  const { count } = await callJson<LineMemberCountResponse>(
    api,
    `${chatPath(sourceType, sourceId)}/members/count`
  );
  return count;
}

/** Get the bot's own account: user ID, basic ID, display name, chat mode. */
export async function getBotInfo(
  api: LineApiOptions
): Promise<LineBotInfoResponse> {
  return await callJson<LineBotInfoResponse>(api, "/v2/bot/info");
}

/**
 * Make the bot leave a group chat or multi-person chat.
 *
 * @throws LineApiError with code `NOT_FOUND` when the bot is not in the chat
 */
export async function leaveChat(
  api: LineApiOptions,
  sourceType: LineGroupOrRoomType,
  sourceId: string
): Promise<void> {
  // A body-less request defaults to GET, so the method must be explicit.
  await callLineApi(api, `${chatPath(sourceType, sourceId)}/leave`, {
    method: "POST",
  });
}

// ---------------------------------------------------------------------------
// Loading animation and read receipts
// ---------------------------------------------------------------------------

/**
 * Snap a duration to one LINE accepts: rounded up to a multiple of 5 seconds,
 * then clamped to 5–60.
 *
 * Rounding up keeps the animation on screen at least as long as asked; LINE
 * rejects anything that is not one of 5, 10, …, 60. Infinities clamp like any
 * other out-of-range value.
 *
 * @throws ValidationError for NaN (for example a config value that failed to
 *   parse), which has no nearest valid duration
 */
export function normalizeLoadingSeconds(seconds: number): number {
  if (typeof seconds !== "number" || Number.isNaN(seconds)) {
    throw new ValidationError(
      "line",
      `Loading seconds must be a number, got ${String(seconds)}`
    );
  }
  const stepped =
    Math.ceil(seconds / LOADING_SECONDS_STEP) * LOADING_SECONDS_STEP;
  return Math.min(LOADING_SECONDS_MAX, Math.max(LOADING_SECONDS_MIN, stepped));
}

/**
 * Show the loading animation in a 1:1 chat.
 *
 * LINE animates one-on-one chats only, so a group (`C…`) or room (`R…`) ID is
 * rejected here rather than spending a request LINE would answer with 400.
 * The animation ends after `seconds` or when the bot's next message arrives.
 * LINE answers 202 even when nothing is shown (the user is not viewing the
 * chat, or blocked the bot), so a resolved call is no proof of display.
 *
 * @param chatId - User ID of the 1:1 chat
 * @param seconds - Duration, snapped with {@link normalizeLoadingSeconds}
 * @throws ValidationError when `chatId` is not a user ID
 */
export async function showLoadingAnimation(
  api: LineApiOptions,
  chatId: string,
  seconds: number = DEFAULT_LOADING_SECONDS
): Promise<void> {
  if (typeof chatId !== "string" || !chatId.startsWith("U")) {
    throw new ValidationError(
      "line",
      'The loading animation only works in 1:1 chats; chatId must be a user ID starting with "U"'
    );
  }
  await callLineApi(api, "/v2/bot/chat/loading/start", {
    body: { chatId, loadingSeconds: normalizeLoadingSeconds(seconds) },
  });
}

/**
 * Mark a user's messages as read, up to the message the token arrived with.
 *
 * The token is the `markAsReadToken` of an inbound message event, and only
 * the bot that received that webhook may use it.
 *
 * @throws LineApiError (400) for an invalid or foreign token
 */
export async function markAsReadByToken(
  api: LineApiOptions,
  markAsReadToken: string
): Promise<void> {
  if (typeof markAsReadToken !== "string" || markAsReadToken.length === 0) {
    throw new ValidationError("line", "markAsReadToken is required");
  }
  await callLineApi(api, "/v2/bot/chat/markAsRead", {
    body: { markAsReadToken },
  });
}

// ---------------------------------------------------------------------------
// Account linking and quota
// ---------------------------------------------------------------------------

/**
 * Issue a link token for account linking.
 *
 * Pass the token to your login page; the user then finishes linking through
 * `https://access.line.me/dialog/bot/accountLink`. LINE documents tokens as
 * valid for 10 minutes and usable once.
 *
 * @returns The link token
 */
export async function issueLinkToken(
  api: LineApiOptions,
  userId: string
): Promise<string> {
  const { linkToken } = await callJson<LineLinkTokenResponse>(
    api,
    `/v2/bot/user/${pathSegment(userId, "userId")}/linkToken`,
    { method: "POST" }
  );
  return linkToken;
}

/**
 * Get this month's message quota together with the messages already sent.
 *
 * Combines `GET /v2/bot/message/quota` and `/quota/consumption`, requested in
 * parallel, so callers can tell how many pushes remain before LINE starts
 * rejecting them.
 */
export async function getMessageQuota(
  api: LineApiOptions
): Promise<LineMessageQuota> {
  const [quota, consumption] = await Promise.all([
    callJson<LineMessageQuotaResponse>(api, "/v2/bot/message/quota"),
    callJson<LineQuotaConsumptionResponse>(
      api,
      "/v2/bot/message/quota/consumption"
    ),
  ]);
  const used = consumption.totalUsage;

  if (quota.type === "limited" && typeof quota.value === "number") {
    return {
      limit: quota.value,
      remaining: Math.max(0, quota.value - used),
      type: "limited",
      used,
    };
  }
  return { type: quota.type, used };
}

// ---------------------------------------------------------------------------
// Follower and member listings
// ---------------------------------------------------------------------------

/**
 * Yield the IDs on every page of a listing, following `next` tokens.
 *
 * Pages are fetched lazily, so a consumer that stops early stops the requests.
 */
async function* paginateIds<TPage extends { next?: string }>(
  api: LineApiOptions,
  path: string,
  idsOf: (page: TPage) => string[] | undefined,
  query: Record<string, number | undefined> = {}
): AsyncGenerator<string> {
  let start: string | undefined;
  do {
    const page = await callJson<TPage>(api, path, {
      query: { ...query, start },
    });
    const ids = idsOf(page) ?? [];
    yield* ids;

    // A token that repeats would loop forever; LINE never sends one, but a
    // proxy or stub in front of it might.
    if (page.next !== undefined && page.next === start) {
      throw new NetworkError(
        "line",
        `${path} returned the same continuation token twice`
      );
    }
    start = page.next;
  } while (start);
}

/**
 * Iterate the user IDs of everyone who added the bot as a friend.
 *
 * LINE offers this to verified and premium accounts only (others get 403),
 * and leaves out users who blocked the bot, deleted their account, or have
 * not consented to profile access.
 *
 * @param options.limit - IDs per page, 1–1000 (LINE defaults to 300)
 * @throws ValidationError immediately, before any request, for a bad `limit`
 *
 * @example
 * ```typescript
 * for await (const userId of iterateFollowerIds(api, { limit: 1000 })) {
 *   console.log(userId);
 * }
 * ```
 */
export function iterateFollowerIds(
  api: LineApiOptions,
  options: { limit?: number } = {}
): AsyncGenerator<string> {
  const { limit } = options;
  if (
    limit !== undefined &&
    !(Number.isInteger(limit) && limit >= 1 && limit <= FOLLOWER_IDS_PAGE_LIMIT)
  ) {
    throw new ValidationError(
      "line",
      `Follower page limit must be an integer from 1 to ${FOLLOWER_IDS_PAGE_LIMIT}, got ${String(limit)}`
    );
  }
  return paginateIds<LineUserIdsPage>(
    api,
    "/v2/bot/followers/ids",
    (page) => page.userIds,
    { limit }
  );
}

/**
 * Iterate the user IDs of a group chat's or multi-person chat's members.
 *
 * Includes members who never added the bot or blocked it. LINE offers this
 * to verified and premium accounts only (others get 403).
 *
 * @throws ValidationError immediately, before any request, for a bad source
 */
export function iterateMemberIds(
  api: LineApiOptions,
  sourceType: LineGroupOrRoomType,
  sourceId: string
): AsyncGenerator<string> {
  return paginateIds<LineMemberIdsPage>(
    api,
    `${chatPath(sourceType, sourceId)}/members/ids`,
    (page) => page.memberIds
  );
}

// ---------------------------------------------------------------------------
// Message validation
// ---------------------------------------------------------------------------

/**
 * Ask LINE whether message objects are valid for a send endpoint, without
 * sending them.
 *
 * Useful for hand-built Flex and template messages, in tests or at startup.
 * LINE checks only the `messages` array, not recipients or other fields.
 * Every rule, the 1–5 message count included, is left to LINE so the answer
 * is always LINE's own verdict.
 *
 * @throws ValidationError for an unknown `kind` (it selects the endpoint) or
 *   when `messages` is not an array
 * @throws LineApiError (400) when LINE rejects the messages; its `details`
 *   name each offending property, e.g. `messages[0].text`
 */
export async function validateMessages(
  api: LineApiOptions,
  kind: LineMessageValidationKind,
  messages: readonly LineOutboundMessage[]
): Promise<void> {
  if (!VALIDATION_KINDS.has(kind)) {
    throw new ValidationError(
      "line",
      `Unknown message validation kind "${String(kind)}"`
    );
  }
  if (!Array.isArray(messages)) {
    throw new ValidationError("line", "messages must be an array");
  }
  await callLineApi(api, `/v2/bot/message/validate/${kind}`, {
    body: { messages },
  });
}

// ---------------------------------------------------------------------------
// Rich menus
// ---------------------------------------------------------------------------

/**
 * Split user IDs into bulk-request chunks.
 *
 * Duplicates are dropped first: a repeated ID would only take up a slot.
 */
function chunkUserIds(userIds: readonly string[]): string[][] {
  const unique = [...new Set(userIds)];
  const chunks: string[][] = [];
  for (let index = 0; index < unique.length; index += RICH_MENU_BULK_LIMIT) {
    chunks.push(unique.slice(index, index + RICH_MENU_BULK_LIMIT));
  }
  return chunks;
}

/**
 * Link a rich menu to one user, replacing their current per-user menu.
 *
 * LINE answers 200 but links nothing for users who blocked the bot, never
 * added it, or belong to another provider.
 *
 * @throws LineApiError with code `NOT_FOUND` for an unknown rich menu
 */
export async function linkRichMenuToUser(
  api: LineApiOptions,
  userId: string,
  richMenuId: string
): Promise<void> {
  const user = pathSegment(userId, "userId");
  const menu = pathSegment(richMenuId, "richMenuId");
  await callLineApi(api, `/v2/bot/user/${user}/richmenu/${menu}`, {
    method: "POST",
  });
}

/** Remove a user's per-user rich menu; the default menu shows again. */
export async function unlinkRichMenuFromUser(
  api: LineApiOptions,
  userId: string
): Promise<void> {
  await callLineApi(
    api,
    `/v2/bot/user/${pathSegment(userId, "userId")}/richmenu`,
    { method: "DELETE" }
  );
}

/**
 * Get the ID of the per-user rich menu linked to a user.
 *
 * @returns The rich menu ID, or null when LINE answers 404: no menu is
 *   linked, or the user is unknown to the bot or not a friend of it
 */
export async function getRichMenuIdOfUser(
  api: LineApiOptions,
  userId: string
): Promise<string | null> {
  const linked = await nullOnNotFound(
    callJson<LineRichMenuIdResponse>(
      api,
      `/v2/bot/user/${pathSegment(userId, "userId")}/richmenu`
    )
  );
  return linked?.richMenuId ?? null;
}

/**
 * Link a rich menu to many users, in requests of up to 500 user IDs.
 *
 * Requests run one after another. LINE applies each asynchronously (202), so
 * a resolved call means "accepted", not "linked", and users who blocked the
 * bot or never added it are skipped. If a request fails, the chunks before it
 * stay linked; linking is idempotent, so retrying the whole list is safe. An
 * empty list sends nothing.
 *
 * @throws LineApiError from the first chunk LINE rejects
 */
export async function linkRichMenuToUsers(
  api: LineApiOptions,
  richMenuId: string,
  userIds: readonly string[]
): Promise<void> {
  requireId(richMenuId, "richMenuId");
  for (const chunk of chunkUserIds(userIds)) {
    await callLineApi(api, "/v2/bot/richmenu/bulk/link", {
      body: { richMenuId, userIds: chunk },
    });
  }
}

/**
 * Remove per-user rich menus from many users, in requests of up to 500 IDs.
 *
 * Same delivery model as {@link linkRichMenuToUsers}: sequential chunks,
 * asynchronous on LINE's side, earlier chunks stay applied when a later one
 * fails, and an empty list sends nothing.
 *
 * @throws LineApiError from the first chunk LINE rejects
 */
export async function unlinkRichMenuFromUsers(
  api: LineApiOptions,
  userIds: readonly string[]
): Promise<void> {
  for (const chunk of chunkUserIds(userIds)) {
    await callLineApi(api, "/v2/bot/richmenu/bulk/unlink", {
      body: { userIds: chunk },
    });
  }
}

/**
 * Make a rich menu the default for every user without a per-user menu.
 *
 * Replaces any default set through the Messaging API, and takes precedence
 * over a default set in LINE Official Account Manager.
 *
 * @throws LineApiError (400) when the menu has no image yet, `NOT_FOUND` for
 *   an unknown menu
 */
export async function setDefaultRichMenu(
  api: LineApiOptions,
  richMenuId: string
): Promise<void> {
  await callLineApi(
    api,
    `/v2/bot/user/all/richmenu/${pathSegment(richMenuId, "richMenuId")}`,
    { method: "POST" }
  );
}

/**
 * Get the ID of the default rich menu set through the Messaging API.
 *
 * @returns The rich menu ID, or null when no default is set (LINE's 404)
 * @throws LineApiError with code `PERMISSION_DENIED` when the default belongs
 *   to another channel, such as LINE Official Account Manager
 */
export async function getDefaultRichMenuId(
  api: LineApiOptions
): Promise<string | null> {
  const current = await nullOnNotFound(
    callJson<LineRichMenuIdResponse>(api, "/v2/bot/user/all/richmenu")
  );
  return current?.richMenuId ?? null;
}

/** Clear the default rich menu set through the Messaging API. */
export async function cancelDefaultRichMenu(
  api: LineApiOptions
): Promise<void> {
  await callLineApi(api, "/v2/bot/user/all/richmenu", { method: "DELETE" });
}

// ---------------------------------------------------------------------------
// Webhook diagnostics
// ---------------------------------------------------------------------------

/** Reject webhook URLs LINE would refuse: non-HTTPS or over 500 characters. */
function assertWebhookUrl(endpoint: string): void {
  if (typeof endpoint !== "string" || endpoint.length > WEBHOOK_URL_LIMIT) {
    throw new ValidationError(
      "line",
      `Webhook URL must be at most ${WEBHOOK_URL_LIMIT} characters`
    );
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ValidationError("line", `Webhook URL "${endpoint}" is not a URL`);
  }
  if (url.protocol !== "https:") {
    throw new ValidationError("line", "Webhook URL must use HTTPS");
  }
}

/** Get the channel's webhook URL and whether webhook delivery is enabled. */
export async function getWebhookEndpoint(
  api: LineApiOptions
): Promise<LineWebhookEndpointResponse> {
  return await callJson<LineWebhookEndpointResponse>(
    api,
    "/v2/bot/channel/webhook/endpoint"
  );
}

/**
 * Have LINE send a test request to a webhook URL and report the outcome.
 *
 * The test request carries an empty `events` array. Without `endpoint`, LINE
 * tests the URL configured for the channel and answers 404 when none is set.
 * LINE allows 60 test requests per hour, so keep this out of hot paths.
 *
 * @param endpoint - HTTPS URL to test instead of the configured one
 * @throws ValidationError when `endpoint` is not an HTTPS URL of at most 500
 *   characters
 */
export async function testWebhookEndpoint(
  api: LineApiOptions,
  endpoint?: string
): Promise<LineWebhookTestResponse> {
  if (endpoint !== undefined) {
    assertWebhookUrl(endpoint);
  }
  return await callJson<LineWebhookTestResponse>(
    api,
    "/v2/bot/channel/webhook/test",
    { body: endpoint === undefined ? {} : { endpoint } }
  );
}

// ---------------------------------------------------------------------------
// Profile cache
// ---------------------------------------------------------------------------

/** Default lifetime of a cached profile: 24 hours. */
export const DEFAULT_PROFILE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Default lifetime of a cached miss (LINE answered 404): 10 minutes.
 *
 * Kept short because a miss usually means the user blocked the bot or never
 * added it, and either can change at any moment.
 */
export const DEFAULT_PROFILE_MISS_TTL_MS = 10 * 60 * 1000;

/** Cap for the in-memory fallback, so a long-lived process stays bounded. */
const MAX_MEMORY_ENTRIES = 500;

/** State key for the profile of a user, as seen from a 1:1 chat. */
export const userProfileKey = (userId: string): string =>
  `line:profile:user:${userId}`;

/**
 * State key for a member's profile inside a group chat or multi-person chat.
 *
 * Kept apart from {@link userProfileKey}: LINE serves member profiles even
 * for users who blocked the bot, so a 1:1 miss says nothing about them.
 */
export const memberProfileKey = (
  sourceType: LineGroupOrRoomType,
  sourceId: string,
  userId: string
): string => `line:profile:${sourceType}:${sourceId}:${userId}`;

/**
 * One cache entry. `profile: null` records a 404; the envelope is what tells
 * a cached miss apart from a key that was never cached, since `state.get`
 * returns null for both.
 */
interface CachedProfile<T> {
  expiresAt: number;
  profile: T | null;
}

/** Where one profile is cached and fetched from. */
interface ProfileTarget {
  key: string;
  path: string;
}

function userTarget(userId: string): ProfileTarget {
  return {
    key: userProfileKey(userId),
    path: `/v2/bot/profile/${pathSegment(userId, "userId")}`,
  };
}

function memberTarget(
  sourceType: LineGroupOrRoomType,
  sourceId: string,
  userId: string
): ProfileTarget {
  const member = pathSegment(userId, "userId");
  return {
    key: memberProfileKey(sourceType, sourceId, userId),
    path: `${chatPath(sourceType, sourceId)}/member/${member}`,
  };
}

/**
 * The profile that names the sender of an event from `source`, or null when
 * the source carries no user (LINE omits `userId` on some group events).
 */
function sourceTarget(source: LineSource | undefined): ProfileTarget | null {
  const userId = source?.userId;
  if (!(source && userId)) {
    return null;
  }
  if (source.type === "user") {
    return userTarget(userId);
  }
  if (source.type === "group" && source.groupId) {
    return memberTarget("group", source.groupId, userId);
  }
  if (source.type === "room" && source.roomId) {
    return memberTarget("room", source.roomId, userId);
  }
  return null;
}

function isCachedProfile(value: unknown): value is CachedProfile<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "expiresAt" in value &&
    typeof value.expiresAt === "number" &&
    "profile" in value
  );
}

/** Reject TTLs that would never expire or make no sense. */
function assertTtl(value: number, name: string): number {
  if (!(Number.isFinite(value) && value >= 0)) {
    throw new ValidationError(
      "line",
      `${name} must be a non-negative number of milliseconds, got ${String(value)}`
    );
  }
  return value;
}

/** Options for {@link LineProfileCache}. */
export interface LineProfileCacheOptions {
  /** Connection settings for the profile requests. */
  api: LineApiOptions;
  /** Resolves the state adapter, or null before `Chat` has initialized. */
  getState: () => LineStateAdapter | null;
  /** Receives cache and lookup failures, which never fail a caller. */
  logger: Logger;
  /**
   * How long a 404 is remembered, in milliseconds. `0` disables it.
   *
   * @default 600000 (10 minutes)
   */
  missTtlMs?: number;
  /** Clock injection point for tests. */
  now?: () => number;
  /**
   * How long a found profile is reused, in milliseconds. `0` disables it.
   *
   * @default 86400000 (24 hours)
   */
  ttlMs?: number;
}

/**
 * Author profile lookups, cached in the Chat SDK state adapter.
 *
 * LINE webhooks carry user IDs but never names, so naming an author costs an
 * API call. Found profiles are kept for a day and 404s for ten minutes, in
 * state so every serverless instance shares them, falling back to a small
 * in-process map while no state adapter is available. Concurrent lookups of
 * one profile share a request: LINE batches a burst of messages from one
 * user into a single webhook.
 *
 * Only a 404 is cached as a miss. Rate limits, 5xx responses, and network
 * failures are never cached, so a LINE hiccup cannot hide names for minutes.
 */
export class LineProfileCache {
  private readonly api: LineApiOptions;
  private readonly getState: () => LineStateAdapter | null;
  private readonly inflight = new Map<string, Promise<unknown>>();
  private readonly logger: Logger;
  private readonly memory = new Map<string, CachedProfile<unknown>>();
  private readonly missTtlMs: number;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: LineProfileCacheOptions) {
    this.api = options.api;
    this.getState = options.getState;
    this.logger = options.logger;
    this.missTtlMs = assertTtl(
      options.missTtlMs ?? DEFAULT_PROFILE_MISS_TTL_MS,
      "missTtlMs"
    );
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = assertTtl(options.ttlMs ?? DEFAULT_PROFILE_TTL_MS, "ttlMs");
  }

  /**
   * Get a user's profile (`GET /v2/bot/profile/{userId}`).
   *
   * @returns The profile, or null when LINE answers 404: the user blocked the
   *   bot, never added or messaged it, or withheld profile consent
   * @throws LineRateLimitError, LineApiError, or NetworkError for any other
   *   failure (not cached)
   */
  async getUserProfile(userId: string): Promise<LineProfileResponse | null> {
    return await this.lookup<LineProfileResponse>(userTarget(userId));
  }

  /**
   * Get a group chat or multi-person chat member's profile.
   *
   * Works for members who never added the bot or blocked it.
   *
   * @returns The profile, or null when LINE answers 404: the bot or the user
   *   is not in the chat
   * @throws LineRateLimitError, LineApiError, or NetworkError for any other
   *   failure (not cached)
   */
  async getMemberProfile(
    sourceType: LineGroupOrRoomType,
    sourceId: string,
    userId: string
  ): Promise<LineMemberProfileResponse | null> {
    return await this.lookup<LineMemberProfileResponse>(
      memberTarget(sourceType, sourceId, userId)
    );
  }

  /**
   * Name the sender of an event: the user's profile in a 1:1 chat, the
   * member profile in a group chat or multi-person chat.
   *
   * Never throws, so message intake cannot break on a profile lookup: any
   * failure is logged and resolves to null, as does a source without a user.
   */
  async resolveSource(
    source: LineSource | undefined
  ): Promise<LineAuthorProfile | null> {
    try {
      const target = sourceTarget(source);
      if (!target) {
        return null;
      }
      const profile = await this.lookup<LineMemberProfileResponse>(target);
      // A profile without a usable name cannot name an author.
      if (
        !profile ||
        typeof profile.displayName !== "string" ||
        profile.displayName.length === 0
      ) {
        return null;
      }
      return profile.pictureUrl
        ? { displayName: profile.displayName, pictureUrl: profile.pictureUrl }
        : { displayName: profile.displayName };
    } catch (error) {
      this.logger.warn("LINE profile lookup failed", {
        error: errorMessage(error),
        sourceType: source?.type,
      });
      return null;
    }
  }

  /**
   * Forget the cached profile {@link resolveSource} would read for a source.
   *
   * Call it on a `follow` event: a user who unblocks the bot would otherwise
   * stay nameless until a cached 404 expires. Never throws.
   */
  async invalidate(source: LineSource | undefined): Promise<void> {
    try {
      const target = sourceTarget(source);
      if (!target) {
        return;
      }
      this.memory.delete(target.key);
      await this.getState()?.delete(target.key);
    } catch (error) {
      this.logger.warn("LINE profile cache invalidation failed", {
        error: errorMessage(error),
        sourceType: source?.type,
      });
    }
  }

  /** Read through the cache, sharing one request between concurrent callers. */
  private lookup<T>(target: ProfileTarget): Promise<T | null> {
    const pending = this.inflight.get(target.key);
    if (pending) {
      // Keys encode the profile kind, so a pending lookup has the same type.
      return pending as Promise<T | null>;
    }
    const request = this.readThrough<T>(target).finally(() => {
      this.inflight.delete(target.key);
    });
    this.inflight.set(target.key, request);
    return request;
  }

  private async readThrough<T>(target: ProfileTarget): Promise<T | null> {
    const cached = await this.read(target.key);
    if (cached) {
      return cached.profile as T | null;
    }
    // Only a 404 resolves to null; anything else propagates uncached.
    const profile = await nullOnNotFound(callJson<T>(this.api, target.path));
    await this.write(
      target.key,
      profile,
      profile === null ? this.missTtlMs : this.ttlMs
    );
    return profile;
  }

  /** Fresh cache entry for a key, or null when absent, stale, or unreadable. */
  private async read(key: string): Promise<CachedProfile<unknown> | null> {
    let entry: unknown;
    try {
      const state = this.getState();
      entry = state ? await state.get(key) : this.memory.get(key);
    } catch (error) {
      // A broken cache must not stop the lookup itself.
      this.logger.warn("LINE profile cache read failed", {
        error: errorMessage(error),
        key,
      });
      return null;
    }
    // `expiresAt` is checked here as well as passed as the state TTL, since
    // not every state backend enforces TTLs.
    return isCachedProfile(entry) && entry.expiresAt > this.now()
      ? entry
      : null;
  }

  /** Best-effort cache write; a failure only costs a repeat request later. */
  private async write(
    key: string,
    profile: unknown,
    ttlMs: number
  ): Promise<void> {
    if (ttlMs === 0) {
      return;
    }
    const entry: CachedProfile<unknown> = {
      expiresAt: this.now() + ttlMs,
      profile,
    };
    try {
      const state = this.getState();
      if (state) {
        await state.set(key, entry, ttlMs);
        return;
      }
      this.remember(key, entry);
    } catch (error) {
      this.logger.warn("LINE profile cache write failed", {
        error: errorMessage(error),
        key,
      });
    }
  }

  /** Store in the bounded in-memory fallback, evicting the oldest entry. */
  private remember(key: string, entry: CachedProfile<unknown>): void {
    this.memory.delete(key);
    if (this.memory.size >= MAX_MEMORY_ENTRIES) {
      const oldest = this.memory.keys().next().value;
      if (oldest !== undefined) {
        this.memory.delete(oldest);
      }
    }
    this.memory.set(key, entry);
  }
}
