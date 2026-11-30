/**
 * Reply-token bookkeeping.
 *
 * LINE gives every inbound event a single-use `replyToken` that expires
 * shortly after delivery. Replying with it is free of the push-message quota,
 * so the adapter always prefers it — but `postMessage` runs after the webhook
 * has returned, often in a different serverless invocation, so the token has
 * to survive outside process memory.
 *
 * The store therefore writes through the Chat SDK state adapter (Redis,
 * Postgres, …) with a TTL, and only falls back to process memory when no
 * state adapter is available (unit tests, `startTyping` before `initialize`).
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#send-reply-message
 */

import type { LineStateAdapter } from "./types";

/** Default lifetime, kept under LINE's own reply-token window. */
export const DEFAULT_REPLY_TOKEN_TTL_MS = 55_000;

/** Cap for the in-memory fallback so a long-lived process cannot grow forever. */
const MAX_FALLBACK_ENTRIES = 500;

/** What the store keeps per thread. */
interface StoredToken {
  /**
   * When the event that carried the token happened (epoch milliseconds).
   * Absent on entries written before it was recorded.
   */
  eventTime?: number;
  /** Epoch milliseconds after which the token is no longer offered. */
  expiresAt: number;
  token: string;
}

/**
 * Oldest event whose reply token is still worth storing: LINE refuses a
 * redelivered event's token once 20 minutes have passed since the event.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#send-reply-message
 */
export const REPLY_TOKEN_MAX_EVENT_AGE_MS = 20 * 60 * 1000;

/** Namespaced state key for one thread's pending reply token. */
export const replyTokenKey = (threadId: string): string =>
  `line:reply-token:${threadId}`;

/**
 * Namespaced state key marking a reply token as handed out.
 *
 * Keyed by the token rather than the thread, so a newer token stored for the
 * same thread is never blocked by an older claim.
 */
export const replyTokenClaimKey = (token: string): string =>
  `line:reply-token-claim:${token}`;

/** Options for {@link ReplyTokenStore}. */
export interface ReplyTokenStoreOptions {
  /** Resolves the state adapter, or null before `Chat` has initialized. */
  getState: () => LineStateAdapter | null;
  /** Clock injection point for tests. */
  now?: () => number;
  /**
   * How long a token stays usable after it is stored, in milliseconds.
   *
   * @default DEFAULT_REPLY_TOKEN_TTL_MS
   */
  ttlMs?: number;
}

/**
 * Process-local stand-in for the state adapter.
 *
 * Mirrors the four state operations the store needs, TTLs included, so the
 * claim logic is written once. JavaScript runs each method to completion, so
 * `setIfNotExists` is atomic here — but only within this one process.
 */
class MemoryTokenState implements LineStateAdapter {
  private readonly entries = new Map<
    string,
    { expiresAt: number | null; value: unknown }
  >();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  delete(key: string): Promise<void> {
    this.entries.delete(key);
    return Promise.resolve();
  }

  get<T = unknown>(key: string): Promise<T | null> {
    return Promise.resolve(this.read(key) as T | null);
  }

  set<T = unknown>(key: string, value: T, ttlMs?: number): Promise<void> {
    this.write(key, value, ttlMs);
    return Promise.resolve();
  }

  setIfNotExists(
    key: string,
    value: unknown,
    ttlMs?: number
  ): Promise<boolean> {
    if (this.read(key) !== null) {
      return Promise.resolve(false);
    }
    this.write(key, value, ttlMs);
    return Promise.resolve(true);
  }

  private read(key: string): unknown {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  private write(key: string, value: unknown, ttlMs: number | undefined): void {
    // Re-inserting keeps the map ordered by last write. Every key lives at
    // most one TTL, so the stalest key is also the first to expire — the
    // one to drop when the cap is reached.
    this.entries.delete(key);
    if (this.entries.size >= MAX_FALLBACK_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) {
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, {
      expiresAt: ttlMs === undefined ? null : this.now() + ttlMs,
      value,
    });
  }
}

/**
 * Single-use reply-token store shared by every instance of the bot.
 *
 * `take()` hands each token to at most one caller. It reads the thread's
 * newest token, then claims that token with `setIfNotExists`, which the state
 * adapter performs atomically (Redis `SET NX`, a conflict-ignoring Postgres
 * insert, …). A concurrent send — in this process or in another serverless
 * instance — that loses the claim gets null and pushes instead.
 *
 * Two limits are worth knowing:
 * - The guarantee is only as strong as the state adapter's `setIfNotExists`.
 *   The in-memory fallback is atomic within a single process only.
 * - A claim records that a token was handed out, not that LINE accepted it.
 *   When a send fails before LINE could consume the token, {@link restore}
 *   hands it back; after a 5xx the outcome is unknown and is left to the
 *   caller (`LineDelivery`).
 */
export class ReplyTokenStore {
  private readonly getState: () => LineStateAdapter | null;
  private readonly memory: MemoryTokenState;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(options: ReplyTokenStoreOptions) {
    this.getState = options.getState;
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? DEFAULT_REPLY_TOKEN_TTL_MS;
    this.memory = new MemoryTokenState(this.now);
  }

  /**
   * Remember a thread's reply token.
   *
   * Pass the event's `timestamp` as `eventTime` so a token from an older
   * event — a redelivered backlog, or events processed out of order — never
   * displaces a fresher one, and a token LINE has already retired (event
   * more than {@link REPLY_TOKEN_MAX_EVENT_AGE_MS} old) is not stored at all.
   * The compare is not atomic; both tokens are valid inside that window, so
   * a lost race only costs which of two usable tokens is kept.
   */
  async set(
    threadId: string,
    token: string,
    eventTime?: number
  ): Promise<void> {
    const now = this.now();
    if (
      eventTime !== undefined &&
      now - eventTime >= REPLY_TOKEN_MAX_EVENT_AGE_MS
    ) {
      return;
    }

    const state = this.backend();
    const key = replyTokenKey(threadId);
    if (eventTime !== undefined) {
      const current = await state.get<StoredToken>(key);
      if (
        current &&
        current.expiresAt > now &&
        current.eventTime !== undefined &&
        current.eventTime > eventTime
      ) {
        return;
      }
    }

    const entry: StoredToken = { expiresAt: now + this.ttlMs, token };
    if (eventTime !== undefined) {
      entry.eventTime = eventTime;
    }
    await state.set(key, entry, this.ttlMs);
  }

  /**
   * Claim the token for a thread.
   *
   * The thread's entry is left in place: deleting it after the claim could
   * erase a newer token that a concurrent webhook stored in between, and the
   * claim key already stops the old token from being handed out twice.
   *
   * @returns The token, or null when none is stored, it has expired, or
   *   another caller claimed it first.
   */
  async take(threadId: string): Promise<string | null> {
    const state = this.backend();
    const entry = await state.get<StoredToken>(replyTokenKey(threadId));
    if (!entry || entry.expiresAt <= this.now()) {
      return null;
    }

    // The claim lives for a full TTL, which always outlasts the entry it
    // guards (stored at most `ttlMs` ago), even across instances whose
    // clocks disagree slightly.
    const claimed = await state.setIfNotExists(
      replyTokenClaimKey(entry.token),
      true,
      this.ttlMs
    );
    return claimed ? entry.token : null;
  }

  /**
   * Give back a token whose send failed before LINE consumed it, such as a
   * `429` or a payload the platform rejected with `400`.
   *
   * Releases the claim so the next send can reply for free. A newer token
   * stored for the thread meanwhile is kept, since it has more time left.
   * When the thread's entry is gone, it is rewritten only if `expiresAt` says
   * the token is still usable.
   *
   * @param expiresAt - Epoch milliseconds the token stays usable until, for
   *   re-creating an entry that has already been dropped. Capped at the
   *   store's TTL from now, so the claim TTL keeps covering the entry.
   */
  async restore(
    threadId: string,
    token: string,
    expiresAt?: number
  ): Promise<void> {
    const state = this.backend();
    const key = replyTokenKey(threadId);
    const current = await state.get<StoredToken>(key);

    if (!current && expiresAt !== undefined) {
      const now = this.now();
      const until = Math.min(expiresAt, now + this.ttlMs);
      if (until > now) {
        const entry: StoredToken = { expiresAt: until, token };
        await state.set(key, entry, until - now);
      }
    }

    await state.delete(replyTokenClaimKey(token));
  }

  /** The shared state adapter, or process memory when there is none yet. */
  private backend(): LineStateAdapter {
    return this.getState() ?? this.memory;
  }
}
