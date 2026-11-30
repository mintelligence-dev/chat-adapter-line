import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REPLY_TOKEN_TTL_MS,
  REPLY_TOKEN_MAX_EVENT_AGE_MS,
  ReplyTokenStore,
  replyTokenClaimKey,
  replyTokenKey,
} from "../reply-token";
import type { LineStateAdapter } from "../types";

const THREAD = "line:Ubot:user:U1";

/** Let other pending operations run, like a round trip to Redis would. */
const yieldToOthers = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

/**
 * In-memory stand-in for a Chat SDK state adapter, with TTL bookkeeping.
 *
 * Every operation yields before touching the map, so concurrent callers
 * interleave the way they do against a networked store — a read-then-delete
 * store would hand the same token to two callers here.
 */
function createFakeState(now: () => number) {
  const store = new Map<string, { expiresAt: number | null; value: unknown }>();

  const live = (key: string) => {
    const entry = store.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= now()) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };

  const write = (key: string, value: unknown, ttlMs?: number) => {
    store.set(key, {
      expiresAt: ttlMs === undefined ? null : now() + ttlMs,
      value,
    });
  };

  const state: LineStateAdapter = {
    delete: vi.fn(async (key: string) => {
      await yieldToOthers();
      store.delete(key);
    }),
    get: vi.fn(async (key: string) => {
      await yieldToOthers();
      return live(key)?.value ?? null;
    }) as LineStateAdapter["get"],
    set: vi.fn(async (key: string, value: unknown, ttlMs?: number) => {
      await yieldToOthers();
      write(key, value, ttlMs);
    }),
    setIfNotExists: vi.fn(
      async (key: string, value: unknown, ttlMs?: number) => {
        await yieldToOthers();
        if (live(key)) {
          return false;
        }
        write(key, value, ttlMs);
        return true;
      }
    ),
  };

  return { state, store };
}

describe("ReplyTokenStore with a state adapter", () => {
  let clock: number;
  let fake: ReturnType<typeof createFakeState>;
  let store: ReplyTokenStore;

  const newInstance = () =>
    new ReplyTokenStore({
      getState: () => fake.state,
      now: () => clock,
      ttlMs: 55_000,
    });

  beforeEach(() => {
    clock = 1_000_000;
    fake = createFakeState(() => clock);
    store = newInstance();
  });

  it("stores the token under a namespaced key with a TTL", async () => {
    await store.set(THREAD, "token-a");

    expect(fake.store.has(replyTokenKey(THREAD))).toBe(true);
    expect(fake.store.get(replyTokenKey(THREAD))?.expiresAt).toBe(
      clock + 55_000
    );
  });

  it("returns the token once, then null — LINE accepts each token once", async () => {
    await store.set(THREAD, "token-a");

    expect(await store.take(THREAD)).toBe("token-a");
    expect(await store.take(THREAD)).toBeNull();
  });

  it("claims the token with setIfNotExists for a full TTL", async () => {
    await store.set(THREAD, "token-a");
    await store.take(THREAD);

    expect(fake.state.setIfNotExists).toHaveBeenCalledWith(
      "line:reply-token-claim:token-a",
      true,
      55_000
    );
    expect(replyTokenClaimKey("token-a")).toBe(
      "line:reply-token-claim:token-a"
    );
  });

  it("survives a fresh adapter instance — the point of state-backed storage", async () => {
    await store.set(THREAD, "token-a");

    // A new serverless invocation: new adapter object, same state adapter.
    const revived = new ReplyTokenStore({
      getState: () => fake.state,
      now: () => clock,
    });

    expect(await revived.take(THREAD)).toBe("token-a");
  });

  it("gives the token to exactly one of two instances taking it at once", async () => {
    await store.set(THREAD, "token-a");
    const other = newInstance();

    const results = await Promise.all([store.take(THREAD), other.take(THREAD)]);

    // Both instances read the entry before either claimed it, so a
    // read-then-delete store would have handed the token to both.
    const reads = vi.mocked(fake.state.get).mock.invocationCallOrder;
    const claims = vi.mocked(fake.state.setIfNotExists).mock
      .invocationCallOrder;
    expect(reads).toHaveLength(2);
    expect(claims).toHaveLength(2);
    expect(Math.max(...reads)).toBeLessThan(Math.min(...claims));

    expect(results.filter((token) => token === "token-a")).toHaveLength(1);
    expect(results.filter((token) => token === null)).toHaveLength(1);
  });

  it("hands a token out once across many concurrent takers", async () => {
    await store.set(THREAD, "token-a");
    const takers = Array.from({ length: 8 }, newInstance);

    const results = await Promise.all(
      takers.map((taker) => taker.take(THREAD))
    );

    expect(results.filter((token) => token !== null)).toEqual(["token-a"]);
  });

  it("keeps a newer token stored while a take was in flight", async () => {
    await store.set(THREAD, "token-a");

    // A second webhook lands between the read and the claim.
    const claim = fake.state.setIfNotExists;
    fake.state.setIfNotExists = async (key, value, ttlMs) => {
      fake.state.setIfNotExists = claim;
      await store.set(THREAD, "token-b");
      return claim(key, value, ttlMs);
    };

    expect(await store.take(THREAD)).toBe("token-a");
    expect(await store.take(THREAD)).toBe("token-b");
  });

  it("drops an expired token instead of replying with it", async () => {
    await store.set(THREAD, "token-a");
    clock += 55_001;

    expect(await store.take(THREAD)).toBeNull();
  });

  it("does not offer a token past its expiry even if the backend still holds it", async () => {
    await store.set(THREAD, "token-a");
    // Some backends evict lazily; the stored expiry still rules.
    const entry = fake.store.get(replyTokenKey(THREAD));
    if (entry) {
      entry.expiresAt = null;
    }
    clock += 55_000;

    expect(await store.take(THREAD)).toBeNull();
    expect(fake.state.setIfNotExists).not.toHaveBeenCalled();
  });

  it("keeps the newest token when two events arrive for one thread", async () => {
    await store.set(THREAD, "token-a");
    await store.set(THREAD, "token-b");

    expect(await store.take(THREAD)).toBe("token-b");
  });

  it("offers a newer token even when an older one is claimed", async () => {
    await store.set(THREAD, "token-a");
    expect(await store.take(THREAD)).toBe("token-a");

    await store.set(THREAD, "token-b");
    expect(await store.take(THREAD)).toBe("token-b");
  });

  it("keeps tokens for different threads apart", async () => {
    await store.set(THREAD, "token-a");
    await store.set("line:Ubot:group:C1", "token-b");

    expect(await store.take("line:Ubot:group:C1")).toBe("token-b");
    expect(await store.take(THREAD)).toBe("token-a");
  });

  it("returns null when nothing is stored", async () => {
    expect(await store.take(THREAD)).toBeNull();
    expect(fake.state.setIfNotExists).not.toHaveBeenCalled();
  });

  describe("restore", () => {
    it("makes a claimed token available again, to any instance", async () => {
      await store.set(THREAD, "token-a");
      expect(await store.take(THREAD)).toBe("token-a");

      await store.restore(THREAD, "token-a");

      expect(fake.store.has(replyTokenClaimKey("token-a"))).toBe(false);
      expect(await newInstance().take(THREAD)).toBe("token-a");
    });

    it("keeps the original expiry when the entry is still there", async () => {
      await store.set(THREAD, "token-a");
      await store.take(THREAD);
      clock += 30_000;

      await store.restore(THREAD, "token-a");
      clock += 25_001;

      expect(await store.take(THREAD)).toBeNull();
    });

    it("keeps a newer token stored for the thread meanwhile", async () => {
      await store.set(THREAD, "token-a");
      await store.take(THREAD);
      await store.set(THREAD, "token-b");

      await store.restore(THREAD, "token-a", clock + 10_000);

      expect(await store.take(THREAD)).toBe("token-b");
    });

    it("re-creates a dropped entry when expiresAt says the token is still usable", async () => {
      await store.set(THREAD, "token-a");
      await store.take(THREAD);
      fake.store.delete(replyTokenKey(THREAD));

      await store.restore(THREAD, "token-a", clock + 10_000);

      expect(fake.store.get(replyTokenKey(THREAD))?.expiresAt).toBe(
        clock + 10_000
      );
      expect(await store.take(THREAD)).toBe("token-a");
    });

    it("caps a far-off expiresAt at the store TTL so the claim keeps covering it", async () => {
      await store.restore(THREAD, "token-a", clock + 10 * 60_000);

      expect(fake.store.get(replyTokenKey(THREAD))?.expiresAt).toBe(
        clock + 55_000
      );
    });

    it("does nothing for a dropped entry without a usable expiresAt", async () => {
      await store.restore(THREAD, "token-a");
      await store.restore(THREAD, "token-a", clock - 1);

      expect(fake.store.has(replyTokenKey(THREAD))).toBe(false);
      expect(await store.take(THREAD)).toBeNull();
    });
  });
});

describe("ReplyTokenStore without a state adapter", () => {
  it("falls back to process memory", async () => {
    let clock = 0;
    const store = new ReplyTokenStore({
      getState: () => null,
      now: () => clock,
      ttlMs: 1000,
    });

    await store.set(THREAD, "token-a");
    expect(await store.take(THREAD)).toBe("token-a");
    expect(await store.take(THREAD)).toBeNull();

    await store.set(THREAD, "token-b");
    clock += 1001;
    expect(await store.take(THREAD)).toBeNull();
  });

  it("hands a token to one of two concurrent takers", async () => {
    const store = new ReplyTokenStore({ getState: () => null });
    await store.set(THREAD, "token-a");

    const results = await Promise.all([store.take(THREAD), store.take(THREAD)]);

    expect(results.filter((token) => token === "token-a")).toHaveLength(1);
    expect(results.filter((token) => token === null)).toHaveLength(1);
  });

  it("supports restore", async () => {
    const store = new ReplyTokenStore({ getState: () => null });
    await store.set(THREAD, "token-a");
    await store.take(THREAD);

    await store.restore(THREAD, "token-a");

    expect(await store.take(THREAD)).toBe("token-a");
  });

  it("evicts the stalest entries past its cap", async () => {
    const store = new ReplyTokenStore({ getState: () => null });
    for (let index = 0; index <= 500; index += 1) {
      await store.set(`line:Ubot:user:U${index}`, `token-${index}`);
    }

    expect(await store.take("line:Ubot:user:U0")).toBeNull();
    expect(await store.take("line:Ubot:user:U1")).toBe("token-1");
    expect(await store.take("line:Ubot:user:U500")).toBe("token-500");
  });

  it("switches to the state adapter once one is available", async () => {
    let state: LineStateAdapter | null = null;
    const fake = createFakeState(() => Date.now());
    const store = new ReplyTokenStore({ getState: () => state });

    state = fake.state;
    await store.set(THREAD, "token-a");

    expect(fake.store.has(replyTokenKey(THREAD))).toBe(true);
  });
});

describe("DEFAULT_REPLY_TOKEN_TTL_MS", () => {
  it("stays under LINE's one-minute reply window", () => {
    expect(DEFAULT_REPLY_TOKEN_TTL_MS).toBeLessThan(60_000);
  });
});

describe("event ordering", () => {
  it("keeps a fresher token when an older event's token arrives later", async () => {
    const store = new ReplyTokenStore({
      getState: () => null,
      now: () => 1_000_000,
    });

    await store.set("t", "fresh", 999_000);
    await store.set("t", "stale", 900_000);

    await expect(store.take("t")).resolves.toBe("fresh");
  });

  it("does not store a token from an event LINE has already retired", async () => {
    const now = 10 * 60 * 60 * 1000;
    const store = new ReplyTokenStore({ getState: () => null, now: () => now });

    await store.set("t", "retired", now - REPLY_TOKEN_MAX_EVENT_AGE_MS);

    await expect(store.take("t")).resolves.toBeNull();
  });

  it("still replaces the token when no event time is given", async () => {
    const store = new ReplyTokenStore({
      getState: () => null,
      now: () => 1_000_000,
    });

    await store.set("t", "first", 999_000);
    await store.set("t", "second");

    await expect(store.take("t")).resolves.toBe("second");
  });
});
