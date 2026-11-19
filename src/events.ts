/**
 * Webhook event plumbing.
 *
 * Everything between "a signed webhook body was parsed" and "a Chat SDK entry
 * point was called":
 *
 * - {@link LineEventDeduper} drops redeliveries of events that already ran.
 * - {@link LineEditOrderGuard} drops `messageEdited` events that arrive after
 *   a newer edit of the same message.
 * - {@link replyTokenOf} reads an event's reply token, ignoring the
 *   placeholders LINE puts on webhook-verification probes.
 * - {@link LineEventHandlers} runs typed LINE-native hooks for every event,
 *   including the ones Chat SDK has no counterpart for.
 * - `to*Event` functions map lifecycle events onto Chat SDK's native events.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#webhook-event-objects
 */

import { ValidationError } from "@chat-adapter/shared";
import type {
  Adapter,
  ChatInstance,
  InstalledEvent,
  Logger,
  MemberJoinedChannelEvent,
  UninstalledEvent,
  WebhookOptions,
} from "chat";
import { sourceIdOf } from "./thread-id";
import type {
  LineEvent,
  LineEventOf,
  LineEventType,
  LineFollowEvent,
  LineJoinEvent,
  LineLeaveEvent,
  LineMemberJoinedEvent,
  LineStateAdapter,
  LineUnfollowEvent,
  LineUnsendEvent,
} from "./types";

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

/**
 * Every webhook event type in webhook.yml. A record rather than an array so
 * the compiler rejects both a missing and a misspelled entry.
 */
const KNOWN_EVENT_TYPES: Record<LineEventType, true> = {
  accountLink: true,
  activated: true,
  beacon: true,
  botResumed: true,
  botSuspended: true,
  deactivated: true,
  delivery: true,
  follow: true,
  join: true,
  leave: true,
  memberJoined: true,
  memberLeft: true,
  membership: true,
  message: true,
  messageEdited: true,
  module: true,
  postback: true,
  unfollow: true,
  unsend: true,
  videoPlayComplete: true,
};

/** Every webhook event type this adapter has typings for. */
export const LINE_EVENT_TYPES: readonly LineEventType[] = Object.freeze(
  Object.keys(KNOWN_EVENT_TYPES) as LineEventType[]
);

/**
 * True when `type` names a webhook event this adapter has typings for.
 *
 * LINE adds event types over time; anything else is still delivered to
 * {@link LineEventHandlers.onAny} handlers, just without a typed shape.
 */
export function isKnownLineEventType(type: unknown): type is LineEventType {
  return typeof type === "string" && Object.hasOwn(KNOWN_EVENT_TYPES, type);
}

// ---------------------------------------------------------------------------
// Reply tokens
// ---------------------------------------------------------------------------

/**
 * Reply tokens LINE puts on webhook-verification probes: all `0` or all `f`
 * (`00000000000000000000000000000000`, `ffffffffffffffffffffffffffffffff`).
 *
 * Replying with one always fails, so it must never displace a thread's real
 * token. No `g` flag: a global regex makes `.test()` stateful.
 */
export const DUMMY_REPLY_TOKEN_PATTERN = /^(?:0+|f+)$/i;

/** True when a reply token is a webhook-verification placeholder. */
export function isDummyReplyToken(token: string | null | undefined): boolean {
  return typeof token === "string" && DUMMY_REPLY_TOKEN_PATTERN.test(token);
}

/** Event types whose payload can carry a reply token (webhook.yml). */
const REPLYABLE_EVENT_TYPES: ReadonlySet<string> = new Set<LineEventType>([
  "accountLink",
  "beacon",
  "follow",
  "join",
  "memberJoined",
  "membership",
  "message",
  "messageEdited",
  "postback",
  "videoPlayComplete",
]);

/** The raw `replyToken` field, read without trusting the event's shape. */
function rawReplyToken(event: LineEvent): string | undefined {
  // `LineEvent` includes the open `LineEventBase`, whose `type` is a plain
  // string, so a `type` check cannot narrow to the events that declare it.
  const token = (event as { replyToken?: unknown }).replyToken;
  return typeof token === "string" && token.length > 0 ? token : undefined;
}

/**
 * The reply token an event carries, when it can be used.
 *
 * Only the ten event types LINE documents as replyable count, and tokens
 * from a webhook-verification probe are dropped. So is any token on a
 * `standby`-mode event: LINE omits it there anyway, because another channel
 * holds the conversation and the bot must not send.
 *
 * @returns The token, or undefined when the event has no usable one
 */
export function replyTokenOf(event: LineEvent): string | undefined {
  if (event.mode === "standby" || !REPLYABLE_EVENT_TYPES.has(event.type)) {
    return undefined;
  }
  const token = rawReplyToken(event);
  return token && !isDummyReplyToken(token) ? token : undefined;
}

/**
 * True when an event belongs to a webhook-verification probe — it carries
 * one of the placeholder reply tokens.
 *
 * Probe events look like ordinary messages from a user that does not exist,
 * so handing them to bot logic only produces failed sends.
 */
export function isVerifyProbeEvent(event: LineEvent): boolean {
  return isDummyReplyToken(rawReplyToken(event));
}

/**
 * True when the bot itself is the event's author.
 *
 * Always false without a known bot user ID, so an event lacking `userId` is
 * never mistaken for the bot's own.
 */
export function isSelfEvent(
  event: LineEvent,
  botUserId: string | null | undefined
): boolean {
  return Boolean(botUserId) && event.source?.userId === botUserId;
}

/** The event's `webhookEventId`, when it is usable as a key. */
function webhookEventIdOf(event: LineEvent): string | undefined {
  const id = event.webhookEventId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

// ---------------------------------------------------------------------------
// Process-memory fallback
// ---------------------------------------------------------------------------

/** Most entries a store keeps in process memory when no state adapter exists. */
export const MEMORY_FALLBACK_LIMIT = 1000;

/**
 * A size-capped map whose entries also expire.
 *
 * Least-recently-used entries go first: reads and writes move a key to the
 * end of the map's insertion order, so the first key is always the stalest.
 */
class BoundedTtlMap<V> {
  private readonly entries = new Map<string, { expiresAt: number; value: V }>();
  private readonly limit: number;
  private readonly now: () => number;

  constructor(limit: number, now: () => number) {
    this.limit = limit;
    this.now = now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    this.entries.delete(key);
    if (entry.expiresAt <= this.now()) {
      return undefined;
    }
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: V, ttlMs: number): void {
    this.entries.delete(key);
    if (this.entries.size >= this.limit) {
      const stalest = this.entries.keys().next().value;
      if (stalest !== undefined) {
        this.entries.delete(stalest);
      }
    }
    this.entries.set(key, { expiresAt: this.now() + ttlMs, value });
  }

  delete(key: string): void {
    this.entries.delete(key);
  }
}

/**
 * Validate a TTL option, falling back to `fallback` when it is undefined.
 *
 * @throws ValidationError when the TTL is not a positive, finite number
 */
function resolveTtl(
  ttlMs: number | undefined,
  fallback: number,
  label: string
): number {
  if (ttlMs === undefined) {
    return fallback;
  }
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new ValidationError(
      "line",
      `${label} must be a positive, finite number of milliseconds; got ${String(ttlMs)}`
    );
  }
  return ttlMs;
}

// ---------------------------------------------------------------------------
// Redelivery dedupe
// ---------------------------------------------------------------------------

/**
 * How long a claimed webhook event ID is remembered: 24 hours.
 *
 * An adapter default, not a LINE limit — it only has to outlast LINE's
 * redelivery attempts for one event.
 */
export const DEFAULT_EVENT_DEDUPE_TTL_MS = 86_400_000;

/** Namespaced state key that marks a webhook event as claimed. */
export const eventDedupeKey = (webhookEventId: string): string =>
  `line:event:${webhookEventId}`;

/** Options for {@link LineEventDeduper}. */
export interface LineEventDeduperOptions {
  /** Resolves the state adapter, or null before `Chat` has initialized. */
  getState: () => LineStateAdapter | null;
  /** Clock injection point for tests. */
  now?: () => number;
  /**
   * How long a claimed event ID is remembered, in milliseconds.
   *
   * @default DEFAULT_EVENT_DEDUPE_TTL_MS
   */
  ttlMs?: number;
}

/**
 * Lets each webhook event through once, however often LINE delivers it.
 *
 * LINE redelivers events whose webhook was not answered with 2xx, and
 * `webhookEventId` stays the same across those attempts. {@link claim}
 * records the ID with `setIfNotExists`, which the state adapter performs
 * atomically, so even two instances racing on the same redelivery hand it to
 * exactly one of them.
 *
 * - Events without a `webhookEventId` cannot be told apart and are always
 *   claimed.
 * - Without a state adapter (before `initialize`, in unit tests) claims live
 *   in a bounded in-memory LRU of {@link MEMORY_FALLBACK_LIMIT} IDs, which
 *   only dedupes within one process.
 * - State adapter failures propagate. Falling back to process memory then
 *   would split the dedupe record across instances.
 */
export class LineEventDeduper {
  private readonly getState: () => LineStateAdapter | null;
  private readonly memory: BoundedTtlMap<true>;
  private readonly ttlMs: number;

  /**
   * @throws ValidationError when `ttlMs` is not a positive, finite number
   */
  constructor(options: LineEventDeduperOptions) {
    this.getState = options.getState;
    this.ttlMs = resolveTtl(
      options.ttlMs,
      DEFAULT_EVENT_DEDUPE_TTL_MS,
      "The event dedupe TTL"
    );
    this.memory = new BoundedTtlMap(
      MEMORY_FALLBACK_LIMIT,
      options.now ?? (() => Date.now())
    );
  }

  /**
   * Claim an event for processing.
   *
   * @returns true the first time an event ID is seen (or when the event has
   *   none), false for a duplicate
   */
  async claim(event: LineEvent): Promise<boolean> {
    const id = webhookEventIdOf(event);
    if (!id) {
      return true;
    }

    // Resolved on every call: the adapter builds this store before Chat SDK
    // hands it a state adapter.
    const state = this.getState();
    if (state) {
      return await state.setIfNotExists(eventDedupeKey(id), true, this.ttlMs);
    }

    if (this.memory.get(id)) {
      return false;
    }
    this.memory.set(id, true, this.ttlMs);
    return true;
  }

  /**
   * Forget a claim so a redelivery of the event is processed again.
   *
   * Call it when handing the event off failed after {@link claim} succeeded.
   * Best-effort and never rejects: it runs on an error path, where a second
   * failure would hide the first. If the state adapter cannot delete the
   * key, the claim simply lives out its TTL.
   */
  async release(event: LineEvent): Promise<void> {
    const id = webhookEventIdOf(event);
    if (!id) {
      return;
    }
    this.memory.delete(id);

    const state = this.getState();
    if (!state) {
      return;
    }
    try {
      await state.delete(eventDedupeKey(id));
    } catch {
      // Swallowed on purpose; see the method comment.
    }
  }
}

// ---------------------------------------------------------------------------
// Edit ordering
// ---------------------------------------------------------------------------

/**
 * How long the newest edit timestamp per message is remembered: 24 hours.
 *
 * An adapter default, not a LINE limit. Out-of-order edits arrive within
 * LINE's delivery and redelivery window; exact redeliveries are already
 * dropped by {@link LineEventDeduper}.
 */
export const DEFAULT_EDIT_ORDER_TTL_MS = 86_400_000;

/** Namespaced state key holding the newest edit timestamp of a message. */
export const editOrderKey = (messageId: string): string =>
  `line:edit:${messageId}`;

/** Options for {@link LineEditOrderGuard}. */
export interface LineEditOrderGuardOptions {
  /** Resolves the state adapter, or null before `Chat` has initialized. */
  getState: () => LineStateAdapter | null;
  /** Clock injection point for tests. */
  now?: () => number;
  /**
   * How long a message's newest edit timestamp is remembered, in milliseconds.
   *
   * @default DEFAULT_EDIT_ORDER_TTL_MS
   */
  ttlMs?: number;
}

/**
 * Keeps stale `messageEdited` events away from handlers.
 *
 * LINE documents that edit events may arrive out of order and that the one
 * with the largest `timestamp` holds the latest text. The guard records the
 * newest timestamp seen per message and rejects anything older or equal, so
 * an earlier edit never overwrites a later one downstream.
 *
 * Best-effort under concurrency: the state adapter offers no compare-and-set.
 * The first edit of a message is recorded atomically with `setIfNotExists`,
 * but two later edits of the same message processed at the same instant can
 * both read the old timestamp and both pass. Edits are human actions, so the
 * window is one state round trip wide and rarely matters.
 *
 * Without a state adapter, timestamps live in a bounded in-memory LRU of
 * {@link MEMORY_FALLBACK_LIMIT} messages. State adapter failures propagate.
 */
export class LineEditOrderGuard {
  private readonly getState: () => LineStateAdapter | null;
  private readonly memory: BoundedTtlMap<number>;
  private readonly ttlMs: number;

  /**
   * @throws ValidationError when `ttlMs` is not a positive, finite number
   */
  constructor(options: LineEditOrderGuardOptions) {
    this.getState = options.getState;
    this.ttlMs = resolveTtl(
      options.ttlMs,
      DEFAULT_EDIT_ORDER_TTL_MS,
      "The edit order TTL"
    );
    this.memory = new BoundedTtlMap(
      MEMORY_FALLBACK_LIMIT,
      options.now ?? (() => Date.now())
    );
  }

  /**
   * Record an edit and decide whether it is the newest one seen.
   *
   * @param messageId - The edited message's ID (`event.message.id`)
   * @param timestamp - The edit event's `timestamp`, in milliseconds
   * @returns false when an edit with the same or a later timestamp was
   *   already accepted for this message
   * @throws ValidationError when the message ID is empty or the timestamp is
   *   not a finite number
   */
  async accept(messageId: string, timestamp: number): Promise<boolean> {
    if (typeof messageId !== "string" || messageId.length === 0) {
      throw new ValidationError("line", "An edited message needs a message ID");
    }
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
      throw new ValidationError(
        "line",
        `Edit timestamp for message ${messageId} must be a finite number; got ${String(timestamp)}`
      );
    }

    const state = this.getState();
    if (!state) {
      return this.acceptInMemory(messageId, timestamp);
    }

    const key = editOrderKey(messageId);
    // The first edit of a message needs no comparison, and claiming it
    // atomically closes the race for the common single-edit case.
    if (await state.setIfNotExists(key, timestamp, this.ttlMs)) {
      return true;
    }

    const newest = await state.get<unknown>(key);
    if (typeof newest === "number" && newest >= timestamp) {
      return false;
    }
    await state.set(key, timestamp, this.ttlMs);
    return true;
  }

  private acceptInMemory(messageId: string, timestamp: number): boolean {
    const newest = this.memory.get(messageId);
    if (newest !== undefined && newest >= timestamp) {
      return false;
    }
    this.memory.set(messageId, timestamp, this.ttlMs);
    return true;
  }
}

// ---------------------------------------------------------------------------
// LINE-native event hooks
// ---------------------------------------------------------------------------

/** Where a webhook event was delivered. */
export interface LineEventContext {
  /** Bot user ID the webhook was addressed to (`destination`). */
  destination: string;
  /**
   * Chat SDK thread ID of the event's user, group, or room. Null for events
   * without an addressable source (`module`, `botSuspended`, `delivery`, …).
   */
  threadId: string | null;
}

/** Handler for one LINE webhook event type. */
export type LineEventHandler<T extends LineEventType> = (
  event: LineEventOf<T>,
  context: LineEventContext
) => void | Promise<void>;

/** Handler for every LINE webhook event, including types newer than this adapter. */
export type LineAnyEventHandler = (
  event: LineEvent,
  context: LineEventContext
) => void | Promise<void>;

/** One `on`/`onAny` call. */
interface Registration {
  readonly handler: LineAnyEventHandler;
  /** Event type to match; undefined matches every event. */
  readonly type?: string;
}

/**
 * Registry of LINE-native event handlers.
 *
 * Exposes every webhook event — beacon, accountLink, membership, standby-mode
 * traffic, and whatever LINE adds next — to bot code, whether or not Chat SDK
 * has a hook for it.
 */
export class LineEventHandlers {
  // A fresh entry per registration: the same function registered twice is
  // two subscriptions, each removed only by its own unsubscribe.
  private readonly registrations = new Set<Registration>();

  /** Number of registered handlers. */
  get size(): number {
    return this.registrations.size;
  }

  /**
   * Run `handler` for every event of one type.
   *
   * @returns A function that removes this registration; calling it again is
   *   a no-op
   */
  on<T extends LineEventType>(
    type: T,
    handler: LineEventHandler<T>
  ): () => void {
    // Sound because dispatch only hands this handler events whose `type`
    // is `T`.
    return this.register({ handler: handler as LineAnyEventHandler, type });
  }

  /**
   * Run `handler` for every event, including unknown types.
   *
   * @returns A function that removes this registration; calling it again is
   *   a no-op
   */
  onAny(handler: LineAnyEventHandler): () => void {
    return this.register({ handler });
  }

  /**
   * Start every handler that matches the event, in registration order.
   *
   * Never throws and never waits: handlers start immediately but run on
   * their own, so the webhook can be acknowledged before they finish. Each
   * handler's promise goes to `options.waitUntil` to keep a serverless
   * function alive until it settles. A handler that throws or rejects is
   * logged and does not affect the others.
   *
   * As with Chat SDK's own handlers, `waitUntil` receives promises that
   * always fulfill unless `options.propagateHandlerErrors` is set.
   */
  dispatch(
    event: LineEvent,
    context: LineEventContext,
    options?: WebhookOptions,
    logger?: Logger
  ): void {
    // Snapshot first: a handler that subscribes during dispatch must not
    // receive the event that is already being delivered.
    const matching = [...this.registrations].filter(
      (registration) =>
        registration.type === undefined || registration.type === event.type
    );

    for (const { handler } of matching) {
      // The async wrapper turns a synchronous throw into a rejection.
      const task = (async () => handler(event, context))();
      const tracked = task.catch((error: unknown) => {
        logger?.error("LINE event handler failed", {
          error,
          type: event.type,
          webhookEventId: event.webhookEventId,
        });
      });
      registerTask(
        options?.propagateHandlerErrors ? task : tracked,
        options,
        logger
      );
    }
  }

  private register(registration: Registration): () => void {
    this.registrations.add(registration);
    return () => {
      this.registrations.delete(registration);
    };
  }
}

/**
 * Hand a task to `waitUntil` without letting it throw.
 *
 * Some hosts throw from `waitUntil` outside a request scope (for example
 * Next.js `after`); that must not abort the remaining handlers.
 */
function registerTask(
  task: Promise<unknown>,
  options: WebhookOptions | undefined,
  logger: Logger | undefined
): void {
  if (!options?.waitUntil) {
    return;
  }
  try {
    options.waitUntil(task);
  } catch (error) {
    logger?.warn("LINE event handler could not be passed to waitUntil", {
      error,
    });
  }
}

// ---------------------------------------------------------------------------
// Chat SDK mappers
// ---------------------------------------------------------------------------

/** Where a mapped Chat SDK event belongs. */
export interface LineChatEventTarget {
  /** The adapter that received the webhook. */
  adapter: Adapter;
  /** Chat SDK thread ID of the event's user, group, or room. */
  threadId: string;
}

/** The argument `ChatInstance.processMessageDeleted` takes. */
export type ChatMessageDeletedInput = Parameters<
  ChatInstance["processMessageDeleted"]
>[0];

/** LINE events that add the bot to, or remove it from, a conversation. */
export type LineInstallationEvent =
  | LineFollowEvent
  | LineJoinEvent
  | LineLeaveEvent
  | LineUnfollowEvent;

/**
 * Map a follow or join to Chat SDK's `InstalledEvent`, for
 * `chat.processInstalled`.
 */
export function toInstallationEvent(
  event: LineFollowEvent | LineJoinEvent,
  target: LineChatEventTarget
): InstalledEvent;
/**
 * Map an unfollow (block) or leave to Chat SDK's `UninstalledEvent`, for
 * `chat.processUninstalled`.
 */
export function toInstallationEvent(
  event: LineLeaveEvent | LineUnfollowEvent,
  target: LineChatEventTarget
): UninstalledEvent;
/**
 * Map any installation lifecycle event: `follow` and `join` become
 * `action: "add"`, `unfollow` and `leave` become `action: "remove"`.
 */
export function toInstallationEvent(
  event: LineInstallationEvent,
  target: LineChatEventTarget
): InstalledEvent | UninstalledEvent;
/**
 * Map a LINE installation lifecycle event onto Chat SDK.
 *
 * `follow` means a user added (or unblocked) the bot, `unfollow` that they
 * blocked it; `join` and `leave` are the bot entering or leaving a group or
 * multi-person chat. `conversationId` is that user, group, or room ID, and
 * `channelId` is the thread ID, which `bot.channel()` and `bot.thread()`
 * both accept for later proactive sends.
 *
 * @throws ValidationError when the event has no user, group, or room ID
 */
export function toInstallationEvent(
  event: LineInstallationEvent,
  { adapter, threadId }: LineChatEventTarget
): InstalledEvent | UninstalledEvent {
  const conversationId = event.source ? sourceIdOf(event.source) : null;
  if (!conversationId) {
    throw new ValidationError(
      "line",
      `LINE ${event.type} event has no user, group, or room ID`
    );
  }

  const userId = event.source?.userId;
  const base = {
    adapter,
    channelId: threadId,
    conversationId,
    // Stable across redeliveries, so handlers can use it for idempotency.
    id: webhookEventIdOf(event) ?? `${event.type}:${event.timestamp}`,
    raw: event,
    ...(userId ? { userId } : {}),
  };

  return event.type === "follow" || event.type === "join"
    ? { ...base, action: "add" }
    : { ...base, action: "remove" };
}

/**
 * Map a `memberJoined` event to one Chat SDK `MemberJoinedChannelEvent` per
 * user, for `chat.processMemberJoinedChannel`.
 *
 * LINE omits `userId` for members whose profile it cannot share; those
 * members are skipped because Chat SDK requires a user ID.
 */
export function toMemberJoinedEvents(
  event: LineMemberJoinedEvent,
  { adapter, threadId }: LineChatEventTarget
): MemberJoinedChannelEvent[] {
  const joined: MemberJoinedChannelEvent[] = [];
  for (const member of event.joined?.members ?? []) {
    if (member?.userId) {
      joined.push({ adapter, channelId: threadId, userId: member.userId });
    }
  }
  return joined;
}

/**
 * Map an `unsend` event to the argument of `chat.processMessageDeleted`.
 *
 * LINE reports only the ID of the withdrawn message, so there is no
 * `previousMessage`. LINE asks bots not to use unsent content again: purge it
 * from your own stores in an `onMessageDeleted` handler. Chat SDK's persisted
 * thread history has no delete API, so the text stays there until its TTL.
 *
 * @throws ValidationError when the event names no message
 */
export function toMessageDeletedEvent(
  event: LineUnsendEvent,
  { adapter, channelId, threadId }: LineChatEventTarget & { channelId: string }
): ChatMessageDeletedInput {
  const messageId = event.unsend?.messageId;
  if (!messageId) {
    throw new ValidationError("line", "LINE unsend event has no message ID");
  }

  return {
    adapter,
    channelId,
    deletedAt: Number.isFinite(event.timestamp)
      ? new Date(event.timestamp)
      : undefined,
    messageId,
    raw: event,
    threadId,
  };
}
