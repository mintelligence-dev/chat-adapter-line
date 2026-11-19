import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ValidationError } from "@chat-adapter/shared";
import {
  createMockAdapter,
  createMockChatInstance,
  createMockLogger,
  createMockState,
} from "@chat-adapter/tests";
import type {
  InstalledEvent,
  MemberJoinedChannelEvent,
  UninstalledEvent,
  WebhookOptions,
} from "chat";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import {
  type ChatMessageDeletedInput,
  DEFAULT_EDIT_ORDER_TTL_MS,
  DEFAULT_EVENT_DEDUPE_TTL_MS,
  DUMMY_REPLY_TOKEN_PATTERN,
  editOrderKey,
  eventDedupeKey,
  isDummyReplyToken,
  isKnownLineEventType,
  isSelfEvent,
  isVerifyProbeEvent,
  LINE_EVENT_TYPES,
  type LineChatEventTarget,
  LineEditOrderGuard,
  type LineEventContext,
  LineEventDeduper,
  LineEventHandlers,
  type LineInstallationEvent,
  MEMORY_FALLBACK_LIMIT,
  replyTokenOf,
  toInstallationEvent,
  toMemberJoinedEvents,
  toMessageDeletedEvent,
} from "../events";
import type {
  LineBeaconEvent,
  LineEvent,
  LineEventOf,
  LineEventType,
  LineMessageEditedEvent,
  LineStateAdapter,
  LineWebhookPayload,
} from "../types";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURE_DIR = join(ROOT, "fixtures", "webhooks");
const JSON_EXTENSION_PATTERN = /\.json$/;
/** Flags that make a RegExp remember `lastIndex` between calls. */
const STATEFUL_FLAGS_PATTERN = /[gy]/;

const BOT = "U4af4980629e6c8f3e2b1e5b7f3e6a111";
const USER = "U80696558e1aa831182e6f5fa1b1b1111";
const GROUP = "Ca56f94637cc4347f13c68ea2f1b1b111";
const ROOM = "Ra8dbf4673c4c812cd491258f1b1b1111";
const DM_THREAD = `line:${BOT}:user:${USER}`;
const GROUP_THREAD = `line:${BOT}:group:${GROUP}`;
const ROOM_THREAD = `line:${BOT}:room:${ROOM}`;

/** Every `type` in webhook.yml's `Event` discriminator mapping. */
const WEBHOOK_YML_EVENT_TYPES = [
  "accountLink",
  "activated",
  "beacon",
  "botResumed",
  "botSuspended",
  "deactivated",
  "delivery",
  "follow",
  "join",
  "leave",
  "memberJoined",
  "memberLeft",
  "membership",
  "message",
  "messageEdited",
  "module",
  "postback",
  "unfollow",
  "unsend",
  "videoPlayComplete",
] as const;

/** Event types webhook.yml gives a `replyToken` property. */
const REPLYABLE_TYPES = [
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
] as const;

/** Fixtures added alongside this module; their IDs follow LINE's formats exactly. */
const NEW_FIXTURES = [
  "account-link-failed",
  "account-link-ok",
  "activated",
  "beacon",
  "bot-resumed",
  "bot-suspended",
  "deactivated",
  "delivery",
  "follow-unblocked",
  "image-set",
  "leave-group",
  "member-left",
  "membership-joined",
  "membership-left",
  "membership-renewed",
  "message-edited-group",
  "message-edited-out-of-order",
  "module-attached",
  "module-detached",
  "postback-date",
  "postback-redelivery",
  "postback-richmenu-switch",
  "postback-time",
  "text-group-mention-all-and-users",
  "text-standby",
  "verify-dummy-tokens",
  "video",
  "video-play-complete",
] as const;

const fixtureNames = readdirSync(FIXTURE_DIR)
  .filter((name) => name.endsWith(".json"))
  .map((name) => name.replace(JSON_EXTENSION_PATTERN, ""))
  .sort();

function loadFixture(name: string): LineWebhookPayload {
  return JSON.parse(
    readFileSync(join(FIXTURE_DIR, `${name}.json`), "utf8")
  ) as LineWebhookPayload;
}

/** The fixture's events; throws unless there are some, all of `type`. */
function fixtureEvents<T extends LineEventType>(
  name: string,
  type: T
): LineEventOf<T>[] {
  const { events } = loadFixture(name);
  if (events.length === 0) {
    throw new Error(`${name} has no events`);
  }
  for (const event of events) {
    if (event.type !== type) {
      throw new Error(`${name} has a ${event.type} event, expected ${type}`);
    }
  }
  return events as LineEventOf<T>[];
}

/** The fixture's first event, asserting its type. */
function fixtureEvent<T extends LineEventType>(
  name: string,
  type: T
): LineEventOf<T> {
  const [event] = fixtureEvents(name, type);
  if (!event) {
    throw new Error(`${name} has no events`);
  }
  return event;
}

/** A minimal event of any type, for cases no fixture covers. */
function syntheticEvent(fields: Record<string, unknown>): LineEvent {
  return {
    deliveryContext: { isRedelivery: false },
    mode: "active",
    source: { type: "user", userId: USER },
    timestamp: 1_791_512_100_000,
    type: "message",
    webhookEventId: "01M4F75E6K5DYPVR6T76T0RVC1",
    ...fields,
  } as LineEvent;
}

/** Let every queued microtask (handler bodies, `.catch` callbacks) run. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** State that fails every call, to check errors are not swallowed. */
function failingState(error: Error): LineStateAdapter {
  return {
    delete: vi.fn().mockRejectedValue(error),
    get: vi.fn().mockRejectedValue(error),
    set: vi.fn().mockRejectedValue(error),
    setIfNotExists: vi.fn().mockRejectedValue(error),
  };
}

// events.ts never makes HTTP calls; any fetch would be a bug.
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  if (fetchMock.mock.calls.length > 0) {
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    throw new Error(`events.ts made HTTP calls: ${urls.join(", ")}`);
  }
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

describe("LINE_EVENT_TYPES", () => {
  it("lists exactly the event types in webhook.yml", () => {
    expect([...LINE_EVENT_TYPES].sort()).toEqual([...WEBHOOK_YML_EVENT_TYPES]);
  });

  it("cannot be mutated by consumers", () => {
    expect(Object.isFrozen(LINE_EVENT_TYPES)).toBe(true);
  });
});

describe("isKnownLineEventType", () => {
  it("accepts every webhook.yml event type", () => {
    for (const type of WEBHOOK_YML_EVENT_TYPES) {
      expect(isKnownLineEventType(type), type).toBe(true);
    }
  });

  it("rejects unknown names, prototype keys, and non-strings", () => {
    for (const value of [
      "undefined",
      "Message",
      "toString",
      "hasOwnProperty",
      "",
      undefined,
      null,
      42,
      {},
    ]) {
      expect(isKnownLineEventType(value), String(value)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Reply tokens
// ---------------------------------------------------------------------------

describe("isDummyReplyToken", () => {
  it("detects the all-zero and all-f verify tokens", () => {
    expect(isDummyReplyToken("00000000000000000000000000000000")).toBe(true);
    expect(isDummyReplyToken("ffffffffffffffffffffffffffffffff")).toBe(true);
    expect(isDummyReplyToken("FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF")).toBe(true);
  });

  it("does not flag real tokens, even ones made only of 0 and f", () => {
    for (const token of [
      "0f3779fba3b349968c5d07db31eab56f",
      "nHuyWiB7yP5Zw52FIkcQobQuGDXCTA",
      "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f",
      "000000000000000000000000000000001",
    ]) {
      expect(isDummyReplyToken(token), token).toBe(false);
    }
  });

  it("treats missing tokens as not dummy", () => {
    expect(isDummyReplyToken(undefined)).toBe(false);
    expect(isDummyReplyToken(null)).toBe(false);
    expect(isDummyReplyToken("")).toBe(false);
  });

  it("uses a stateless pattern, so repeated checks agree", () => {
    expect(DUMMY_REPLY_TOKEN_PATTERN.flags).not.toMatch(STATEFUL_FLAGS_PATTERN);
    const token = "00000000000000000000000000000000";
    expect([1, 2, 3].map(() => DUMMY_REPLY_TOKEN_PATTERN.test(token))).toEqual([
      true,
      true,
      true,
    ]);
  });
});

describe("replyTokenOf", () => {
  it.each(REPLYABLE_TYPES)("returns the token of a %s event", (type) => {
    const event = syntheticEvent({
      replyToken: "6e4a26e73e88a9ccf1ec6ed68aeba6fd",
      type,
    });
    expect(replyTokenOf(event)).toBe("6e4a26e73e88a9ccf1ec6ed68aeba6fd");
  });

  it("ignores a token on event types LINE never makes replyable", () => {
    const replyable = new Set<string>(REPLYABLE_TYPES);
    for (const type of WEBHOOK_YML_EVENT_TYPES.filter(
      (name) => !replyable.has(name)
    )) {
      const event = syntheticEvent({
        replyToken: "6e4a26e73e88a9ccf1ec6ed68aeba6fd",
        type,
      });
      expect(replyTokenOf(event), type).toBeUndefined();
    }
    expect(
      replyTokenOf(
        syntheticEvent({
          replyToken: "6e4a26e73e88a9ccf1ec6ed68aeba6fd",
          type: "somethingNew",
        })
      )
    ).toBeUndefined();
  });

  it("reads tokens from real fixtures", () => {
    expect(replyTokenOf(fixtureEvent("follow", "follow"))).toBe(
      "ff3779fba3b349968c5d07db31eab56f"
    );
    expect(replyTokenOf(fixtureEvent("member-joined", "memberJoined"))).toBe(
      "113779fba3b349968c5d07db31eab56f"
    );
    expect(replyTokenOf(fixtureEvent("beacon", "beacon"))).toBe(
      "f3767f63077d35f352e0d904aff60fc9"
    );
    expect(
      replyTokenOf(fixtureEvent("message-edited-group", "messageEdited"))
    ).toBe("b503a6197188165bef2d9bfd72d9584c");
  });

  it("returns undefined where LINE sends no token", () => {
    expect(
      replyTokenOf(fixtureEvent("account-link-failed", "accountLink"))
    ).toBeUndefined();
    expect(replyTokenOf(fixtureEvent("unfollow", "unfollow"))).toBeUndefined();
    expect(
      replyTokenOf(fixtureEvent("text-standby", "message"))
    ).toBeUndefined();
  });

  it("drops the webhook-verify probe's placeholder tokens", () => {
    for (const event of fixtureEvents("verify-dummy-tokens", "message")) {
      expect(replyTokenOf(event)).toBeUndefined();
    }
  });

  it("drops a token on a standby-mode event", () => {
    const event = syntheticEvent({
      mode: "standby",
      replyToken: "6e4a26e73e88a9ccf1ec6ed68aeba6fd",
    });
    expect(replyTokenOf(event)).toBeUndefined();
  });

  it("ignores empty and non-string tokens", () => {
    expect(replyTokenOf(syntheticEvent({ replyToken: "" }))).toBeUndefined();
    expect(replyTokenOf(syntheticEvent({ replyToken: 42 }))).toBeUndefined();
    expect(replyTokenOf(syntheticEvent({ replyToken: null }))).toBeUndefined();
  });
});

describe("isVerifyProbeEvent", () => {
  it("recognizes both events of the verify probe", () => {
    const events = fixtureEvents("verify-dummy-tokens", "message");
    expect(events.map(isVerifyProbeEvent)).toEqual([true, true]);
  });

  it("does not flag ordinary events", () => {
    expect(isVerifyProbeEvent(fixtureEvent("text-dm", "message"))).toBe(false);
    expect(isVerifyProbeEvent(fixtureEvent("unfollow", "unfollow"))).toBe(
      false
    );
  });
});

describe("isSelfEvent", () => {
  it("is true when the bot is the source user", () => {
    const event = syntheticEvent({ source: { type: "user", userId: BOT } });
    expect(isSelfEvent(event, BOT)).toBe(true);
  });

  it("is false for other users", () => {
    expect(isSelfEvent(fixtureEvent("text-dm", "message"), BOT)).toBe(false);
  });

  it("is false without a known bot user ID, even for sourceless events", () => {
    const sourceless = fixtureEvent("bot-suspended", "botSuspended");
    for (const botUserId of [undefined, null, ""]) {
      expect(isSelfEvent(sourceless, botUserId)).toBe(false);
      expect(isSelfEvent(fixtureEvent("join-group", "join"), botUserId)).toBe(
        false
      );
    }
  });
});

// ---------------------------------------------------------------------------
// Redelivery dedupe
// ---------------------------------------------------------------------------

describe("LineEventDeduper", () => {
  describe("with a state adapter", () => {
    it("claims an event once and reports the redelivery as a duplicate", async () => {
      const state = createMockState();
      const deduper = new LineEventDeduper({ getState: () => state });
      const first = fixtureEvent("postback-redelivery", "postback");
      const redelivery = {
        ...first,
        deliveryContext: { isRedelivery: true },
      };

      expect(
        await deduper.claim({
          ...first,
          deliveryContext: { isRedelivery: false },
        })
      ).toBe(true);
      expect(await deduper.claim(redelivery)).toBe(false);
      expect(state.cache.has(eventDedupeKey(first.webhookEventId ?? ""))).toBe(
        true
      );
    });

    it("stores line:event:{webhookEventId} with the 24-hour default TTL", async () => {
      const state = createMockState();
      // The adapter passes `config.eventDedupeTtlMs`, which may be undefined.
      const deduper = new LineEventDeduper({
        getState: () => state,
        ttlMs: undefined,
      });
      const event = fixtureEvent("beacon", "beacon");

      await deduper.claim(event);

      expect(state.setIfNotExists).toHaveBeenCalledWith(
        `line:event:${event.webhookEventId}`,
        true,
        DEFAULT_EVENT_DEDUPE_TTL_MS
      );
      expect(DEFAULT_EVENT_DEDUPE_TTL_MS).toBe(86_400_000);
    });

    it("passes a custom TTL through", async () => {
      const state = createMockState();
      const deduper = new LineEventDeduper({
        getState: () => state,
        ttlMs: 3_600_000,
      });
      await deduper.claim(fixtureEvent("beacon", "beacon"));
      expect(state.setIfNotExists).toHaveBeenCalledWith(
        expect.any(String),
        true,
        3_600_000
      );
    });

    it("claims distinct events independently", async () => {
      const state = createMockState();
      const deduper = new LineEventDeduper({ getState: () => state });
      const [first, second] = fixtureEvents("image-set", "message");

      expect(await deduper.claim(first as LineEvent)).toBe(true);
      expect(await deduper.claim(second as LineEvent)).toBe(true);
    });

    it("hands a concurrent redelivery to exactly one caller", async () => {
      const state = createMockState();
      const deduper = new LineEventDeduper({ getState: () => state });
      const event = fixtureEvent("text-dm", "message");

      const results = await Promise.all([
        deduper.claim(event),
        deduper.claim(event),
        deduper.claim(event),
      ]);

      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("dedupes across instances that share the state adapter", async () => {
      const state = createMockState();
      const instanceA = new LineEventDeduper({ getState: () => state });
      const instanceB = new LineEventDeduper({ getState: () => state });
      const event = fixtureEvent("text-dm", "message");

      expect(await instanceA.claim(event)).toBe(true);
      expect(await instanceB.claim(event)).toBe(false);
    });

    it("resolves the state adapter on every call, not at construction", async () => {
      let state: LineStateAdapter | null = null;
      const deduper = new LineEventDeduper({ getState: () => state });
      const shared = createMockState();
      state = shared;

      await deduper.claim(fixtureEvent("text-dm", "message"));

      expect(shared.setIfNotExists).toHaveBeenCalledTimes(1);
    });

    it("always claims events without a webhookEventId, without touching state", async () => {
      const state = createMockState();
      const deduper = new LineEventDeduper({ getState: () => state });
      for (const webhookEventId of [undefined, ""]) {
        const event = syntheticEvent({ webhookEventId });
        expect(await deduper.claim(event)).toBe(true);
        expect(await deduper.claim(event)).toBe(true);
      }
      expect(state.setIfNotExists).not.toHaveBeenCalled();
    });

    it("release lets a redelivery through after a failed hand-off", async () => {
      const state = createMockState();
      const deduper = new LineEventDeduper({ getState: () => state });
      const event = fixtureEvent("postback-redelivery", "postback");

      expect(await deduper.claim(event)).toBe(true);
      await deduper.release(event);

      expect(state.delete).toHaveBeenCalledWith(
        eventDedupeKey(event.webhookEventId ?? "")
      );
      expect(await deduper.claim(event)).toBe(true);
      expect(await deduper.claim(event)).toBe(false);
    });

    it("release ignores events without a webhookEventId", async () => {
      const state = createMockState();
      const deduper = new LineEventDeduper({ getState: () => state });
      await deduper.release(syntheticEvent({ webhookEventId: undefined }));
      expect(state.delete).not.toHaveBeenCalled();
    });

    it("propagates state failures from claim instead of guessing", async () => {
      const deduper = new LineEventDeduper({
        getState: () => failingState(new Error("redis down")),
      });
      await expect(
        deduper.claim(fixtureEvent("text-dm", "message"))
      ).rejects.toThrow("redis down");
    });

    it("release never rejects, so it cannot mask the error that triggered it", async () => {
      const deduper = new LineEventDeduper({
        getState: () => failingState(new Error("redis down")),
      });
      await expect(
        deduper.release(fixtureEvent("text-dm", "message"))
      ).resolves.toBeUndefined();
    });
  });

  describe("without a state adapter", () => {
    it("dedupes in process memory", async () => {
      const deduper = new LineEventDeduper({ getState: () => null });
      const event = fixtureEvent("text-dm", "message");

      expect(await deduper.claim(event)).toBe(true);
      expect(await deduper.claim(event)).toBe(false);

      await deduper.release(event);
      expect(await deduper.claim(event)).toBe(true);
    });

    it("forgets a claim once its TTL has passed", async () => {
      let now = 1_000_000;
      const deduper = new LineEventDeduper({
        getState: () => null,
        now: () => now,
        ttlMs: 60_000,
      });
      const event = fixtureEvent("text-dm", "message");

      expect(await deduper.claim(event)).toBe(true);
      now += 59_999;
      expect(await deduper.claim(event)).toBe(false);
      now += 1;
      expect(await deduper.claim(event)).toBe(true);
    });

    it(`keeps at most ${MEMORY_FALLBACK_LIMIT} IDs, evicting the least recently used`, async () => {
      const deduper = new LineEventDeduper({ getState: () => null });
      const byId = (id: number) =>
        syntheticEvent({ webhookEventId: `evt-${id}` });

      for (let id = 0; id < MEMORY_FALLBACK_LIMIT; id++) {
        expect(await deduper.claim(byId(id))).toBe(true);
      }
      // Seeing evt-0 again makes it recent; evt-1 becomes the stalest.
      expect(await deduper.claim(byId(0))).toBe(false);
      expect(await deduper.claim(byId(MEMORY_FALLBACK_LIMIT))).toBe(true);

      expect(await deduper.claim(byId(0))).toBe(false);
      expect(await deduper.claim(byId(1))).toBe(true);
    });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects a TTL of %s",
    (ttlMs) => {
      expect(
        () => new LineEventDeduper({ getState: () => null, ttlMs })
      ).toThrow(ValidationError);
    }
  );
});

// ---------------------------------------------------------------------------
// Edit ordering
// ---------------------------------------------------------------------------

describe("LineEditOrderGuard", () => {
  const editPair = () => {
    const [newest, older] = fixtureEvents(
      "message-edited-out-of-order",
      "messageEdited"
    ) as [LineMessageEditedEvent, LineMessageEditedEvent];
    return { newest, older };
  };

  describe("with a state adapter", () => {
    it("drops an older edit that arrives after a newer one", async () => {
      const state = createMockState();
      const guard = new LineEditOrderGuard({ getState: () => state });
      const { newest, older } = editPair();

      expect(newest.message.id).toBe(older.message.id);
      expect(newest.timestamp).toBeGreaterThan(older.timestamp);

      expect(await guard.accept(newest.message.id, newest.timestamp)).toBe(
        true
      );
      expect(await guard.accept(older.message.id, older.timestamp)).toBe(false);
      expect(state.cache.get(editOrderKey(newest.message.id))).toBe(
        newest.timestamp
      );
    });

    it("accepts edits that arrive in order", async () => {
      const state = createMockState();
      const guard = new LineEditOrderGuard({ getState: () => state });
      const { newest, older } = editPair();

      expect(await guard.accept(older.message.id, older.timestamp)).toBe(true);
      expect(await guard.accept(newest.message.id, newest.timestamp)).toBe(
        true
      );
      expect(state.cache.get(`line:edit:${newest.message.id}`)).toBe(
        newest.timestamp
      );
    });

    it("drops an edit with the same timestamp as the newest one", async () => {
      const state = createMockState();
      const guard = new LineEditOrderGuard({ getState: () => state });

      expect(await guard.accept("m1", 2000)).toBe(true);
      expect(await guard.accept("m1", 2000)).toBe(false);
    });

    it("claims the first edit atomically with the 24-hour default TTL", async () => {
      const state = createMockState();
      const guard = new LineEditOrderGuard({
        getState: () => state,
        ttlMs: undefined,
      });

      await guard.accept("m1", 2000);

      expect(state.setIfNotExists).toHaveBeenCalledWith(
        "line:edit:m1",
        2000,
        DEFAULT_EDIT_ORDER_TTL_MS
      );
      expect(state.set).not.toHaveBeenCalled();
      expect(DEFAULT_EDIT_ORDER_TTL_MS).toBe(86_400_000);
    });

    it("refreshes the record and TTL when a newer edit wins", async () => {
      const state = createMockState();
      const guard = new LineEditOrderGuard({
        getState: () => state,
        ttlMs: 600_000,
      });

      await guard.accept("m1", 1000);
      await guard.accept("m1", 3000);

      expect(state.set).toHaveBeenCalledWith("line:edit:m1", 3000, 600_000);
    });

    it("tracks each message separately", async () => {
      const state = createMockState();
      const guard = new LineEditOrderGuard({ getState: () => state });

      expect(await guard.accept("m1", 5000)).toBe(true);
      expect(await guard.accept("m2", 1000)).toBe(true);
      expect(await guard.accept("m1", 4000)).toBe(false);
    });

    it("overwrites a record that is not a timestamp", async () => {
      const state = createMockState();
      state.cache.set(editOrderKey("m1"), "corrupted");
      const guard = new LineEditOrderGuard({ getState: () => state });

      expect(await guard.accept("m1", 1000)).toBe(true);
      expect(state.cache.get(editOrderKey("m1"))).toBe(1000);
    });

    it("propagates state failures", async () => {
      const guard = new LineEditOrderGuard({
        getState: () => failingState(new Error("redis down")),
      });
      await expect(guard.accept("m1", 1000)).rejects.toThrow("redis down");
    });

    it("resolves the state adapter on every call", async () => {
      let state: LineStateAdapter | null = null;
      const guard = new LineEditOrderGuard({ getState: () => state });
      const shared = createMockState();
      state = shared;

      await guard.accept("m1", 1000);

      expect(shared.setIfNotExists).toHaveBeenCalledTimes(1);
    });
  });

  describe("without a state adapter", () => {
    it("orders edits in process memory", async () => {
      const guard = new LineEditOrderGuard({ getState: () => null });
      const { newest, older } = editPair();

      expect(await guard.accept(newest.message.id, newest.timestamp)).toBe(
        true
      );
      expect(await guard.accept(older.message.id, older.timestamp)).toBe(false);
      expect(await guard.accept(newest.message.id, newest.timestamp + 1)).toBe(
        true
      );
    });

    it("forgets a message once its TTL has passed", async () => {
      let now = 1_000_000;
      const guard = new LineEditOrderGuard({
        getState: () => null,
        now: () => now,
        ttlMs: 1000,
      });

      expect(await guard.accept("m1", 5000)).toBe(true);
      expect(await guard.accept("m1", 4000)).toBe(false);
      now += 1000;
      expect(await guard.accept("m1", 4000)).toBe(true);
    });

    it(`keeps at most ${MEMORY_FALLBACK_LIMIT} messages`, async () => {
      const guard = new LineEditOrderGuard({ getState: () => null });

      for (let id = 0; id <= MEMORY_FALLBACK_LIMIT; id++) {
        await guard.accept(`m${id}`, 5000);
      }

      // m0 was evicted, so an older edit is no longer recognized as stale.
      expect(await guard.accept("m0", 1000)).toBe(true);
      expect(await guard.accept(`m${MEMORY_FALLBACK_LIMIT}`, 1000)).toBe(false);
    });
  });

  it("rejects a missing message ID or a non-finite timestamp", async () => {
    const guard = new LineEditOrderGuard({ getState: () => null });

    await expect(guard.accept("", 1000)).rejects.toThrow(ValidationError);
    await expect(guard.accept("m1", Number.NaN)).rejects.toThrow(
      ValidationError
    );
    await expect(
      guard.accept("m1", "1000" as unknown as number)
    ).rejects.toThrow(ValidationError);
  });

  it("rejects an invalid TTL", () => {
    expect(
      () => new LineEditOrderGuard({ getState: () => null, ttlMs: -5 })
    ).toThrow(ValidationError);
  });
});

// ---------------------------------------------------------------------------
// LINE-native event hooks
// ---------------------------------------------------------------------------

describe("LineEventHandlers", () => {
  const context: LineEventContext = { destination: BOT, threadId: DM_THREAD };

  it("types each handler's event by the subscribed type", () => {
    const handlers = new LineEventHandlers();

    handlers.on("beacon", (event, ctx) => {
      expectTypeOf(event).toEqualTypeOf<LineBeaconEvent>();
      expectTypeOf(event.beacon.hwid).toBeString();
      expectTypeOf(ctx).toEqualTypeOf<LineEventContext>();
    });
    handlers.on("postback", (event) => {
      expectTypeOf(event.postback.data).toBeString();
    });
    handlers.onAny((event) => {
      expectTypeOf(event).toEqualTypeOf<LineEvent>();
    });
    // @ts-expect-error beacon events carry no postback
    handlers.on("beacon", (event) => event.postback);
    // @ts-expect-error not a LINE webhook event type
    handlers.on("beaconish", () => undefined);

    expect(handlers.size).toBe(5);
  });

  it("runs typed handlers only for their event type", () => {
    const handlers = new LineEventHandlers();
    const beacon = vi.fn();
    const postback = vi.fn();
    handlers.on("beacon", beacon);
    handlers.on("postback", postback);
    const event = fixtureEvent("beacon", "beacon");

    handlers.dispatch(event, context);

    expect(beacon).toHaveBeenCalledWith(event, context);
    expect(postback).not.toHaveBeenCalled();
  });

  it("runs onAny handlers for every event, including types newer than the adapter", () => {
    const handlers = new LineEventHandlers();
    const any = vi.fn();
    handlers.onAny(any);
    const unknown = syntheticEvent({ type: "somethingNew" });
    const known = fixtureEvent("bot-suspended", "botSuspended");

    handlers.dispatch(unknown, context);
    handlers.dispatch(known, { destination: BOT, threadId: null });

    expect(any).toHaveBeenNthCalledWith(1, unknown, context);
    expect(any).toHaveBeenNthCalledWith(2, known, {
      destination: BOT,
      threadId: null,
    });
  });

  it("starts handlers before dispatch returns, in registration order", () => {
    const handlers = new LineEventHandlers();
    const order: string[] = [];
    handlers.onAny(() => {
      order.push("any-1");
    });
    handlers.on("beacon", () => {
      order.push("beacon");
    });
    handlers.onAny(() => {
      order.push("any-2");
    });

    handlers.dispatch(fixtureEvent("beacon", "beacon"), context);

    expect(order).toEqual(["any-1", "beacon", "any-2"]);
  });

  it("never waits for a handler to finish", () => {
    const handlers = new LineEventHandlers();
    const settled = vi.fn();
    handlers.on("beacon", async () => {
      await new Promise(() => undefined);
      settled();
    });

    const result = handlers.dispatch(fixtureEvent("beacon", "beacon"), context);

    expect(result).toBeUndefined();
    expect(settled).not.toHaveBeenCalled();
  });

  it("unsubscribes exactly the registration it was returned for", () => {
    const handlers = new LineEventHandlers();
    const handler = vi.fn();
    const first = handlers.on("beacon", handler);
    handlers.on("beacon", handler);
    expect(handlers.size).toBe(2);

    handlers.dispatch(fixtureEvent("beacon", "beacon"), context);
    expect(handler).toHaveBeenCalledTimes(2);

    first();
    first();
    expect(handlers.size).toBe(1);

    handlers.dispatch(fixtureEvent("beacon", "beacon"), context);
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it("unsubscribes onAny handlers", () => {
    const handlers = new LineEventHandlers();
    const handler = vi.fn();
    const off = handlers.onAny(handler);

    off();
    handlers.dispatch(fixtureEvent("beacon", "beacon"), context);

    expect(handler).not.toHaveBeenCalled();
    expect(handlers.size).toBe(0);
  });

  it("delivers the current event to the handlers registered when dispatch began", () => {
    const handlers = new LineEventHandlers();
    const late = vi.fn();
    const removed = vi.fn();
    let offRemoved: () => void = () => undefined;
    handlers.onAny(() => {
      handlers.onAny(late);
      offRemoved();
    });
    offRemoved = handlers.onAny(removed);

    handlers.dispatch(fixtureEvent("beacon", "beacon"), context);

    expect(late).not.toHaveBeenCalled();
    expect(removed).toHaveBeenCalledTimes(1);
  });

  it("isolates and logs a handler that throws or rejects", async () => {
    const handlers = new LineEventHandlers();
    const logger = createMockLogger();
    const after = vi.fn();
    const syncError = new Error("sync boom");
    const asyncError = new Error("async boom");
    handlers.on("beacon", () => {
      throw syncError;
    });
    handlers.on("beacon", () => Promise.reject(asyncError));
    handlers.on("beacon", after);
    const event = fixtureEvent("beacon", "beacon");

    expect(() =>
      handlers.dispatch(event, context, undefined, logger)
    ).not.toThrow();
    await flush();

    expect(after).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith("LINE event handler failed", {
      error: syncError,
      type: "beacon",
      webhookEventId: event.webhookEventId,
    });
    expect(logger.error).toHaveBeenCalledWith("LINE event handler failed", {
      error: asyncError,
      type: "beacon",
      webhookEventId: event.webhookEventId,
    });
  });

  it("swallows failures quietly when no logger is given", async () => {
    const handlers = new LineEventHandlers();
    handlers.onAny(() => Promise.reject(new Error("nobody listening")));

    handlers.dispatch(fixtureEvent("beacon", "beacon"), context);
    // An unhandled rejection here would fail the test run.
    await flush();
  });

  it("registers one fulfilling promise per handler with waitUntil", async () => {
    const handlers = new LineEventHandlers();
    const tasks: Promise<unknown>[] = [];
    const options: WebhookOptions = {
      waitUntil: (task) => {
        tasks.push(task);
      },
    };
    let finish: () => void = () => undefined;
    const done = vi.fn();
    handlers.on("beacon", async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      done();
    });
    handlers.on("beacon", () => {
      throw new Error("boom");
    });
    handlers.on("postback", vi.fn());

    handlers.dispatch(
      fixtureEvent("beacon", "beacon"),
      context,
      options,
      createMockLogger()
    );

    expect(tasks).toHaveLength(2);
    expect(done).not.toHaveBeenCalled();
    finish();
    await expect(Promise.all(tasks)).resolves.toEqual([undefined, undefined]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("hands waitUntil the rejecting task when propagateHandlerErrors is set", async () => {
    const handlers = new LineEventHandlers();
    const tasks: Promise<unknown>[] = [];
    const logger = createMockLogger();
    handlers.on("beacon", () => Promise.reject(new Error("visible")));

    handlers.dispatch(
      fixtureEvent("beacon", "beacon"),
      context,
      {
        propagateHandlerErrors: true,
        waitUntil: (task) => {
          tasks.push(task);
        },
      },
      logger
    );

    await expect(tasks[0]).rejects.toThrow("visible");
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it("keeps going when waitUntil itself throws", async () => {
    const handlers = new LineEventHandlers();
    const logger = createMockLogger();
    const second = vi.fn();
    handlers.onAny(vi.fn());
    handlers.onAny(second);

    expect(() =>
      handlers.dispatch(
        fixtureEvent("beacon", "beacon"),
        context,
        {
          waitUntil: () => {
            throw new Error("outside request scope");
          },
        },
        logger
      )
    ).not.toThrow();

    expect(second).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it("does nothing without handlers", () => {
    const handlers = new LineEventHandlers();
    const waitUntil = vi.fn();
    handlers.dispatch(fixtureEvent("beacon", "beacon"), context, { waitUntil });
    expect(waitUntil).not.toHaveBeenCalled();
    expect(handlers.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Chat SDK mappers
// ---------------------------------------------------------------------------

describe("toInstallationEvent", () => {
  const adapter = createMockAdapter("line");

  it("maps a follow to an InstalledEvent for the 1:1 chat", () => {
    const event = fixtureEvent("follow", "follow");
    const installed = toInstallationEvent(event, {
      adapter,
      threadId: DM_THREAD,
    });

    expectTypeOf(installed).toEqualTypeOf<InstalledEvent>();
    expect(installed).toEqual({
      action: "add",
      adapter,
      channelId: DM_THREAD,
      conversationId: USER,
      id: event.webhookEventId,
      raw: event,
      userId: USER,
    });
  });

  it("treats an unblock as an install too", () => {
    const event = fixtureEvent("follow-unblocked", "follow");
    expect(event.follow?.isUnblocked).toBe(true);
    expect(
      toInstallationEvent(event, { adapter, threadId: DM_THREAD }).action
    ).toBe("add");
  });

  it("maps a group join without inventing an actor", () => {
    const event = fixtureEvent("join-group", "join");
    const installed = toInstallationEvent(event, {
      adapter,
      threadId: GROUP_THREAD,
    });

    expect(installed).toEqual({
      action: "add",
      adapter,
      channelId: GROUP_THREAD,
      conversationId: GROUP,
      id: event.webhookEventId,
      raw: event,
    });
    expect("userId" in installed).toBe(false);
  });

  it("maps an unfollow (block) to an UninstalledEvent", () => {
    const event = fixtureEvent("unfollow", "unfollow");
    const removed = toInstallationEvent(event, {
      adapter,
      threadId: DM_THREAD,
    });

    expectTypeOf(removed).toEqualTypeOf<UninstalledEvent>();
    expect(removed).toMatchObject({
      action: "remove",
      channelId: DM_THREAD,
      conversationId: USER,
      userId: USER,
    });
  });

  it("maps a leave to an UninstalledEvent for the group", () => {
    const event = fixtureEvent("leave-group", "leave");
    expect(
      toInstallationEvent(event, { adapter, threadId: GROUP_THREAD })
    ).toEqual({
      action: "remove",
      adapter,
      channelId: GROUP_THREAD,
      conversationId: GROUP,
      id: event.webhookEventId,
      raw: event,
    });
  });

  it("uses the room ID for a multi-person chat", () => {
    const event = syntheticEvent({
      replyToken: "6e4a26e73e88a9ccf1ec6ed68aeba6fd",
      source: { roomId: ROOM, type: "room" },
      type: "join",
    }) as LineEventOf<"join">;

    expect(
      toInstallationEvent(event, { adapter, threadId: ROOM_THREAD })
    ).toMatchObject({ channelId: ROOM_THREAD, conversationId: ROOM });
  });

  it("falls back to type and timestamp when there is no webhookEventId", () => {
    const event = syntheticEvent({
      type: "unfollow",
      webhookEventId: undefined,
    }) as LineEventOf<"unfollow">;

    expect(
      toInstallationEvent(event, { adapter, threadId: DM_THREAD }).id
    ).toBe(`unfollow:${event.timestamp}`);
  });

  it("returns the union for a union input", () => {
    // `as` keeps the declared union: an annotated initializer would narrow it.
    const event = fixtureEvent("leave-group", "leave") as LineInstallationEvent;
    const mapped = toInstallationEvent(event, {
      adapter,
      threadId: GROUP_THREAD,
    });
    expectTypeOf(mapped).toEqualTypeOf<InstalledEvent | UninstalledEvent>();
    expect(mapped.action).toBe("remove");
  });

  it("rejects an event without a user, group, or room ID", () => {
    const event = fixtureEvent("source-without-id", "message");
    const join = { ...event, type: "join" } as unknown as LineEventOf<"join">;

    expect(() =>
      toInstallationEvent(join, { adapter, threadId: GROUP_THREAD })
    ).toThrow(ValidationError);
    expect(() =>
      toInstallationEvent(
        { ...join, source: undefined },
        { adapter, threadId: GROUP_THREAD }
      )
    ).toThrow(ValidationError);
  });
});

describe("toMemberJoinedEvents", () => {
  const adapter = createMockAdapter("line");
  const target: LineChatEventTarget = { adapter, threadId: GROUP_THREAD };

  it("emits one event per joined user", () => {
    const event = fixtureEvent("member-joined", "memberJoined");
    const joined = toMemberJoinedEvents(event, target);

    expectTypeOf(joined).toEqualTypeOf<MemberJoinedChannelEvent[]>();
    expect(joined).toEqual([
      { adapter, channelId: GROUP_THREAD, userId: USER },
    ]);
  });

  it("skips members LINE reports without a user ID", () => {
    const event = {
      ...fixtureEvent("member-joined", "memberJoined"),
      joined: {
        members: [
          { type: "user", userId: "U3c8f1b2a9d4e6f708192a3b4c5d6e7f8" },
          { type: "user" },
          { type: "user", userId: "U5d2e9a7c4b1f8e3d6a0c9b8e7f6a5d4c" },
        ],
      },
    } as unknown as LineEventOf<"memberJoined">;

    expect(toMemberJoinedEvents(event, target).map((e) => e.userId)).toEqual([
      "U3c8f1b2a9d4e6f708192a3b4c5d6e7f8",
      "U5d2e9a7c4b1f8e3d6a0c9b8e7f6a5d4c",
    ]);
  });

  it("returns nothing for a malformed event", () => {
    const event = {
      ...fixtureEvent("member-joined", "memberJoined"),
      joined: undefined,
    } as unknown as LineEventOf<"memberJoined">;
    expect(toMemberJoinedEvents(event, target)).toEqual([]);
  });
});

describe("toMessageDeletedEvent", () => {
  const adapter = createMockAdapter("line");

  it("maps an unsend to processMessageDeleted's input", () => {
    const event = fixtureEvent("unsend", "unsend");
    const deleted = toMessageDeletedEvent(event, {
      adapter,
      channelId: DM_THREAD,
      threadId: DM_THREAD,
    });

    expectTypeOf(deleted).toEqualTypeOf<ChatMessageDeletedInput>();
    expect(deleted).toEqual({
      adapter,
      channelId: DM_THREAD,
      deletedAt: new Date(event.timestamp),
      messageId: "468789577898262530",
      raw: event,
      threadId: DM_THREAD,
    });
  });

  it("omits deletedAt when the timestamp is unusable", () => {
    const event = {
      ...fixtureEvent("unsend", "unsend"),
      timestamp: Number.NaN,
    };
    expect(
      toMessageDeletedEvent(event, {
        adapter,
        channelId: DM_THREAD,
        threadId: DM_THREAD,
      }).deletedAt
    ).toBeUndefined();
  });

  it("rejects an unsend without a message ID", () => {
    const event = {
      ...fixtureEvent("unsend", "unsend"),
      unsend: {},
    } as unknown as LineEventOf<"unsend">;
    expect(() =>
      toMessageDeletedEvent(event, {
        adapter,
        channelId: DM_THREAD,
        threadId: DM_THREAD,
      })
    ).toThrow(ValidationError);
  });
});

describe("mappers feed Chat SDK directly", () => {
  // Mirrors how the adapter wires each mapper into ChatInstance.
  it("dispatches install, uninstall, member-joined, and delete without casts", () => {
    const chat = createMockChatInstance();
    const adapter = createMockAdapter("line");

    chat.processInstalled?.(
      toInstallationEvent(fixtureEvent("follow", "follow"), {
        adapter,
        threadId: DM_THREAD,
      })
    );
    chat.processUninstalled?.(
      toInstallationEvent(fixtureEvent("leave-group", "leave"), {
        adapter,
        threadId: GROUP_THREAD,
      })
    );
    for (const joined of toMemberJoinedEvents(
      fixtureEvent("member-joined", "memberJoined"),
      { adapter, threadId: GROUP_THREAD }
    )) {
      chat.processMemberJoinedChannel(joined);
    }
    chat.processMessageDeleted(
      toMessageDeletedEvent(fixtureEvent("unsend", "unsend"), {
        adapter,
        channelId: DM_THREAD,
        threadId: DM_THREAD,
      })
    );

    expect(chat).toHaveDispatched("processInstalled");
    expect(chat).toHaveDispatched("processUninstalled");
    expect(chat).toHaveDispatched("processMemberJoinedChannel");
    expect(chat).toHaveDispatched("processMessageDeleted");
    expect(chat.processInstalled).toHaveBeenCalledWith(
      expect.objectContaining({ action: "add", conversationId: USER })
    );
    expect(chat.processUninstalled).toHaveBeenCalledWith(
      expect.objectContaining({ action: "remove", conversationId: GROUP })
    );
  });
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const LINE_USER_ID = /^U[0-9a-f]{32}$/;
const LINE_GROUP_ID = /^C[0-9a-f]{32}$/;
const LINE_ROOM_ID = /^R[0-9a-f]{32}$/;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Milliseconds encoded in a ULID's first ten characters. */
function ulidTime(ulid: string): number {
  let time = 0;
  for (const char of ulid.slice(0, 10)) {
    time = time * 32 + CROCKFORD.indexOf(char);
  }
  return time;
}

describe("webhook fixtures", () => {
  it("includes every fixture added with this module", () => {
    for (const name of NEW_FIXTURES) {
      expect(fixtureNames, name).toContain(name);
    }
  });

  it.each(fixtureNames)("%s is a well-formed LINE webhook body", (name) => {
    const raw = readFileSync(join(FIXTURE_DIR, `${name}.json`), "utf8");
    const payload = JSON.parse(raw) as Record<string, unknown>;

    expect(payload.destination).toMatch(LINE_USER_ID);
    expect(Array.isArray(payload.events)).toBe(true);

    for (const event of payload.events as LineEvent[]) {
      expect(isKnownLineEventType(event.type), `${name}: ${event.type}`).toBe(
        true
      );
      expect(Number.isInteger(event.timestamp)).toBe(true);
      expect(["active", "standby"]).toContain(event.mode);
      expect(typeof event.deliveryContext?.isRedelivery).toBe("boolean");

      const source = event.source;
      if (source?.userId) {
        expect(source.userId).toMatch(LINE_USER_ID);
      }
      if (source?.groupId) {
        expect(source.groupId).toMatch(LINE_GROUP_ID);
      }
      if (source?.roomId) {
        expect(source.roomId).toMatch(LINE_ROOM_ID);
      }
    }
  });

  it.each(NEW_FIXTURES)(
    "%s uses ULID event IDs that encode the event time",
    (name) => {
      for (const event of loadFixture(name).events) {
        expect(event.webhookEventId).toMatch(ULID);
        expect(ulidTime(event.webhookEventId ?? "")).toBe(event.timestamp);
      }
    }
  );

  it("documents every fixture in sample-messages.md", () => {
    const docs = readFileSync(join(ROOT, "sample-messages.md"), "utf8");
    for (const name of fixtureNames) {
      expect(docs, name).toContain(`\`${name}.json\``);
    }
  });

  it("image-set: two images share one imageSet", () => {
    const [first, second] = fixtureEvents("image-set", "message");
    const sets = [first, second].map((event) =>
      event?.message.type === "image" ? event.message.imageSet : undefined
    );

    expect(sets[0]?.id).toBeDefined();
    expect(sets[0]?.id).toBe(sets[1]?.id);
    expect(sets.map((set) => set?.index)).toEqual([1, 2]);
    expect(sets.map((set) => set?.total)).toEqual([2, 2]);
  });

  it("message-edited-out-of-order: the newer edit is delivered first", async () => {
    const events = fixtureEvents(
      "message-edited-out-of-order",
      "messageEdited"
    );
    const state = createMockState();
    const guard = new LineEditOrderGuard({ getState: () => state });

    // Edits only happen in group chats.
    expect(events.map((event) => event.source?.type)).toEqual([
      "group",
      "group",
    ]);
    const accepted: boolean[] = [];
    for (const event of events) {
      accepted.push(await guard.accept(event.message.id, event.timestamp));
    }
    expect(accepted).toEqual([true, false]);
    expect(events[0]?.message).toMatchObject({
      text: expect.stringContaining("แก้ครั้งที่ 2"),
    });
  });

  it("text-standby: carries no reply token and is never replyable", () => {
    const event = fixtureEvent("text-standby", "message");
    expect(event.mode).toBe("standby");
    expect("replyToken" in event).toBe(false);
    expect(replyTokenOf(event)).toBeUndefined();
  });

  it("postback-redelivery: is flagged as a redelivery and deduped against its first delivery", async () => {
    const redelivered = fixtureEvent("postback-redelivery", "postback");
    expect(redelivered.deliveryContext?.isRedelivery).toBe(true);

    const state = createMockState();
    const deduper = new LineEventDeduper({ getState: () => state });
    const original = {
      ...redelivered,
      deliveryContext: { isRedelivery: false },
    };

    expect(await deduper.claim(original)).toBe(true);
    expect(await deduper.claim(redelivered)).toBe(false);
  });

  it("postback-richmenu-switch: reports the alias LINE switched to", () => {
    const event = fixtureEvent("postback-richmenu-switch", "postback");
    expect(event.postback.params).toEqual({
      newRichMenuAliasId: "richmenu-alias-b",
      status: "SUCCESS",
    });
  });

  it("account-link fixtures: only a successful link is replyable", () => {
    const ok = fixtureEvent("account-link-ok", "accountLink");
    const failed = fixtureEvent("account-link-failed", "accountLink");

    expect(ok.link.result).toBe("ok");
    expect(replyTokenOf(ok)).toBe(ok.replyToken);
    expect(failed.link.result).toBe("failed");
    expect(replyTokenOf(failed)).toBeUndefined();
  });

  it("membership fixtures cover joined, left, and renewed", () => {
    const kinds = ["joined", "left", "renewed"].map(
      (kind) => fixtureEvent(`membership-${kind}`, "membership").membership.type
    );
    expect(kinds).toEqual(["joined", "left", "renewed"]);
  });

  it("module and suspension fixtures have no source, so no thread", () => {
    for (const [name, type] of [
      ["module-attached", "module"],
      ["module-detached", "module"],
      ["bot-suspended", "botSuspended"],
      ["bot-resumed", "botResumed"],
      ["delivery", "delivery"],
    ] as const) {
      expect(fixtureEvent(name, type).source, name).toBeUndefined();
    }
    expect(fixtureEvent("module-attached", "module").module).toMatchObject({
      botId: BOT,
      type: "attached",
    });
    expect(fixtureEvent("module-detached", "module").module).toMatchObject({
      reason: "bot_deleted",
      type: "detached",
    });
  });

  it("verify-dummy-tokens: mirrors the console probe", () => {
    const events = fixtureEvents("verify-dummy-tokens", "message");
    expect(
      events.map((event) => (event as { replyToken?: string }).replyToken)
    ).toEqual([
      "00000000000000000000000000000000",
      "ffffffffffffffffffffffffffffffff",
    ]);
    expect(events.map((event) => event.message.type)).toEqual([
      "text",
      "sticker",
    ]);
  });
});
