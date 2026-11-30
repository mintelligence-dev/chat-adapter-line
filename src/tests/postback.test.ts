import { ValidationError } from "@chat-adapter/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodePostbackData,
  encodePostback,
  encodePostbackData,
  PARKED_PAYLOAD_TTL_MS,
  POSTBACK_DATA_LIMIT,
  parkedPayloadKey,
} from "../postback";
import type { LineStateAdapter } from "../types";

/**
 * In-memory state with TTL bookkeeping against `Date.now()`, so a faked clock
 * expires parked payloads the way Redis would.
 */
function createFakeState() {
  const store = new Map<string, { expiresAt: number | null; value: unknown }>();

  const live = (key: string) => {
    const entry = store.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };

  const write = (key: string, value: unknown, ttlMs?: number) => {
    store.set(key, {
      expiresAt: ttlMs === undefined ? null : Date.now() + ttlMs,
      value,
    });
  };

  const state = {
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    get: vi.fn(
      async (key: string) => live(key)?.value ?? null
    ) as LineStateAdapter["get"],
    set: vi.fn(async (key: string, value: unknown, ttlMs?: number) => {
      write(key, value, ttlMs);
    }),
    setIfNotExists: vi.fn(
      async (key: string, value: unknown, ttlMs?: number) => {
        if (live(key)) {
          return false;
        }
        write(key, value, ttlMs);
        return true;
      }
    ),
  } satisfies LineStateAdapter;

  return { state, store };
}

/** Characters `chat:{"a":"<id>","v":"<value>"}` spends on everything but the value. */
const inlineOverhead = (actionId: string) =>
  `chat:${JSON.stringify({ a: actionId, v: "" })}`.length;

/** The reference out of `chat-ref:<ref>`. */
const refOf = (data: string) => data.slice("chat-ref:".length);

/** A 2,000-unit Thai value: far past the inline budget, every unit a BMP char. */
const THAI_2000 = "สวัสดีครับ".repeat(200);

/** Thai combining vowels and tone marks: they never start a character. */
const THAI_COMBINING = /[ัิ-ฺ็-๎]/;

/** A parked payload's data: the prefix and 16 random bytes in base64url. */
const PARKED_REF_PATTERN = /^chat-ref:[\w-]{22}$/;
const TOO_LONG_PATTERN = /too long/;

const fetchMock = vi.fn();

beforeEach(() => {
  // Neither encoding nor decoding may touch the network.
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  if (fetchMock.mock.calls.length > 0) {
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    throw new Error(`Postback encoding made HTTP calls: ${urls.join(", ")}`);
  }
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("limits", () => {
  it("matches LINE's postback data limit", () => {
    expect(POSTBACK_DATA_LIMIT).toBe(300);
  });

  it("keeps parked payloads as long as Chat SDK keeps callback tokens", () => {
    expect(PARKED_PAYLOAD_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("namespaces parked keys", () => {
    expect(parkedPayloadKey("abc")).toBe("line:postback:abc");
  });
});

describe("inline payloads", () => {
  it("carries an action ID and value inline", async () => {
    const { state } = createFakeState();
    const data = await encodePostbackData("approve", "req-42", state);

    expect(data.length).toBeLessThanOrEqual(POSTBACK_DATA_LIMIT);
    expect(state.set).not.toHaveBeenCalled();
    expect(await decodePostbackData(data, state)).toEqual({
      actionId: "approve",
      value: "req-42",
    });
  });

  it("keeps a missing value undefined rather than empty", async () => {
    const { state } = createFakeState();
    const data = await encodePostbackData("approve", undefined, state);

    expect(await decodePostbackData(data, state)).toEqual({
      actionId: "approve",
      value: undefined,
    });
  });

  it("round-trips an empty-string value as empty, not missing", async () => {
    const data = await encodePostbackData("approve", "", null);

    expect(await decodePostbackData(data, null)).toEqual({
      actionId: "approve",
      value: "",
    });
  });

  it("reports how the payload fit", async () => {
    expect(await encodePostback("approve", "req-42", null)).toEqual({
      data: 'chat:{"a":"approve","v":"req-42"}',
      encoding: "inline",
    });
  });

  it("encodePostbackData returns the same data as encodePostback", async () => {
    const { data } = await encodePostback("approve", "req-42", null);

    expect(await encodePostbackData("approve", "req-42", null)).toBe(data);
  });

  it("round-trips Thai and emoji inline", async () => {
    const value = "ยืนยัน 👍 การสั่งซื้อ";
    const data = await encodePostbackData("ยืนยัน", value, null);

    expect(await decodePostbackData(data, null)).toEqual({
      actionId: "ยืนยัน",
      value,
    });
  });
});

describe("UTF-16 budget", () => {
  it("inlines a payload of exactly 300 UTF-16 units of Thai and emoji", async () => {
    const { state } = createFakeState();
    // 100 emoji count 200 units; the Thai greeting "sawasdee" is 6 units of
    // base letters plus combining marks. 200 + 13 * 6 + 1 = 279 = 300 - 21.
    const value = `${"😀".repeat(100)}${"สวัสดี".repeat(13)}ก`;
    expect(value.length).toBe(POSTBACK_DATA_LIMIT - inlineOverhead("x"));
    expect(value).toMatch(THAI_COMBINING);

    const { data, encoding } = await encodePostback("x", value, state);

    expect(encoding).toBe("inline");
    expect(data).toHaveLength(POSTBACK_DATA_LIMIT);
    expect(state.set).not.toHaveBeenCalled();
    expect(await decodePostbackData(data, state)).toEqual({
      actionId: "x",
      value,
    });
  });

  it("parks a payload one UTF-16 unit over the limit", async () => {
    const { state } = createFakeState();
    const value = `${"😀".repeat(100)}${"สวัสดี".repeat(13)}กข`;
    expect(value.length).toBe(POSTBACK_DATA_LIMIT - inlineOverhead("x") + 1);

    const { data, encoding } = await encodePostback("x", value, state);

    expect(encoding).toBe("parked");
    expect(await decodePostbackData(data, state)).toEqual({
      actionId: "x",
      value,
    });
  });

  it("counts an emoji as two units, the way LINE does", async () => {
    const { state } = createFakeState();
    // 140 code points would fit if counted as characters; 280 units do not.
    const value = "😀".repeat(140);

    const { encoding } = await encodePostback("x", value, state);

    expect(encoding).toBe("parked");
  });

  it("counts the JSON escapes of quotes and backslashes", async () => {
    const { state } = createFakeState();
    const budget = POSTBACK_DATA_LIMIT - inlineOverhead("x");
    // Each `"` or `\` costs two characters once escaped, so these fit raw
    // (140 characters) but not escaped (280).
    const fits = '"\\'.repeat(Math.floor(budget / 4));
    const overflows = '"'.repeat(Math.floor(budget / 2) + 1);
    expect(inlineOverhead("x") + overflows.length).toBeLessThan(
      POSTBACK_DATA_LIMIT
    );

    const inline = await encodePostback("x", fits, state);
    const parked = await encodePostback("x", overflows, state);

    expect(inline.encoding).toBe("inline");
    expect(inline.data.length).toBeLessThanOrEqual(POSTBACK_DATA_LIMIT);
    expect(parked.encoding).toBe("parked");
    expect(await decodePostbackData(inline.data, state)).toEqual({
      actionId: "x",
      value: fits,
    });
    expect(await decodePostbackData(parked.data, state)).toEqual({
      actionId: "x",
      value: overflows,
    });
  });
});

describe("parked payloads", () => {
  it("round-trips a 2,000-character Thai value through state", async () => {
    const { state } = createFakeState();
    expect(THAI_2000).toHaveLength(2000);
    // The fixture must exercise combining vowels and tone marks.
    expect(THAI_2000).toMatch(THAI_COMBINING);

    const { data, encoding } = await encodePostback(
      "confirm_order",
      THAI_2000,
      state
    );

    expect(encoding).toBe("parked");
    expect(data.length).toBeLessThanOrEqual(POSTBACK_DATA_LIMIT);
    expect(await decodePostbackData(data, state)).toEqual({
      actionId: "confirm_order",
      value: THAI_2000,
    });
  });

  it("parks under a namespaced key with the parked TTL", async () => {
    const { state } = createFakeState();

    const data = await encodePostbackData("approve", THAI_2000, state);

    expect(state.set).toHaveBeenCalledTimes(1);
    expect(state.set).toHaveBeenCalledWith(
      parkedPayloadKey(refOf(data)),
      { a: "approve", v: THAI_2000 },
      PARKED_PAYLOAD_TTL_MS
    );
  });

  it("uses an unguessable 128-bit reference", async () => {
    const { state } = createFakeState();

    const data = await encodePostbackData("approve", THAI_2000, state);

    expect(data).toMatch(PARKED_REF_PATTERN);
  });

  it("gives each parked payload its own ref, even in the same millisecond", async () => {
    const { state, store } = createFakeState();
    const big = (suffix: string) =>
      `${"z".repeat(POSTBACK_DATA_LIMIT * 2)}${suffix}`;

    const first = await encodePostbackData("a", big("-1"), state);
    const second = await encodePostbackData("b", big("-2"), state);

    expect(first).not.toBe(second);
    expect(store.size).toBe(2);
    expect(await decodePostbackData(first, state)).toEqual({
      actionId: "a",
      value: big("-1"),
    });
    expect(await decodePostbackData(second, state)).toEqual({
      actionId: "b",
      value: big("-2"),
    });
  });

  it("stays resolvable after a click, so a button can be tapped again", async () => {
    const { state } = createFakeState();
    const data = await encodePostbackData("approve", THAI_2000, state);

    await decodePostbackData(data, state);

    expect(await decodePostbackData(data, state)).toEqual({
      actionId: "approve",
      value: THAI_2000,
    });
  });

  it("parks an action ID too long to inline when state is available", async () => {
    const { state } = createFakeState();
    const actionId = "a".repeat(POSTBACK_DATA_LIMIT);

    const { data, encoding } = await encodePostback(actionId, undefined, state);

    expect(encoding).toBe("parked");
    expect(await decodePostbackData(data, state)).toEqual({
      actionId,
      value: undefined,
    });
  });

  it("resolves the 12-character refs earlier releases issued", async () => {
    const { state } = createFakeState();
    await state.set(parkedPayloadKey("Ab3_xY-9kLmN"), { a: "legacy", v: "v1" });

    expect(await decodePostbackData("chat-ref:Ab3_xY-9kLmN", state)).toEqual({
      actionId: "legacy",
      value: "v1",
    });
  });
});

describe("expired and unreachable payloads", () => {
  it("resolves until the TTL elapses, then reports the raw ref as expired", async () => {
    vi.useFakeTimers({
      now: new Date("2026-10-09T00:00:00Z"),
      toFake: ["Date"],
    });
    const { state } = createFakeState();
    const data = await encodePostbackData("approve", THAI_2000, state);

    vi.setSystemTime(Date.now() + PARKED_PAYLOAD_TTL_MS - 1);
    expect((await decodePostbackData(data, state)).actionId).toBe("approve");

    vi.setSystemTime(Date.now() + 1);
    expect(await decodePostbackData(data, state)).toEqual({
      actionId: data,
      expired: true,
      value: undefined,
    });
  });

  it("reports a parked ref as expired when there is no state to look in", async () => {
    const { state } = createFakeState();
    const data = await encodePostbackData("approve", THAI_2000, state);

    expect(await decodePostbackData(data, null)).toEqual({
      actionId: data,
      expired: true,
      value: undefined,
    });
  });

  it("keeps a freshly picked date as the value of an expired ref", async () => {
    const { state, store } = createFakeState();
    const data = await encodePostbackData("due", THAI_2000, state);
    store.clear();

    expect(
      await decodePostbackData(data, state, { date: "2026-10-09" })
    ).toEqual({
      actionId: data,
      expired: true,
      params: { date: "2026-10-09" },
      value: "2026-10-09",
    });
  });

  it("treats a corrupt parked entry as expired", async () => {
    const { state } = createFakeState();
    const ref = "corruptEntryRef0000000";
    await state.set(parkedPayloadKey(ref), "not a payload");

    expect(await decodePostbackData(`chat-ref:${ref}`, state)).toMatchObject({
      actionId: `chat-ref:${ref}`,
      expired: true,
    });
  });

  it.each([
    ["characters outside the ref alphabet", "chat-ref:!!bad"],
    ["a ref too short to be one of ours", "chat-ref:abc"],
    ["a ref too long to be one of ours", `chat-ref:${"a".repeat(65)}`],
    ["a key-injection attempt", "chat-ref:../../secrets"],
  ])("passes %s through without reading state", async (_, data) => {
    const { state } = createFakeState();

    expect(await decodePostbackData(data, state)).toEqual({
      actionId: data,
      value: data,
    });
    expect(state.get).not.toHaveBeenCalled();
  });
});

describe("without a state adapter", () => {
  it("drops the value but keeps the action ID deliverable", async () => {
    const value = "x".repeat(POSTBACK_DATA_LIMIT * 2);

    const { data, encoding } = await encodePostback("approve", value, null);

    expect(encoding).toBe("value-dropped");
    expect(data.length).toBeLessThanOrEqual(POSTBACK_DATA_LIMIT);
    expect(await decodePostbackData(data, null)).toEqual({
      actionId: "approve",
      value: undefined,
    });
  });

  it("rejects an action ID that cannot fit at all", async () => {
    const actionId = "a".repeat(POSTBACK_DATA_LIMIT);

    await expect(encodePostback(actionId, undefined, null)).rejects.toThrow(
      ValidationError
    );
    await expect(encodePostbackData(actionId, "v", null)).rejects.toThrow(
      TOO_LONG_PATTERN
    );
  });
});

describe("invalid input", () => {
  it.each([
    ["with state", true],
    ["without state", false],
  ])("rejects an empty action ID %s", async (_, withState) => {
    const state = withState ? createFakeState().state : null;

    await expect(encodePostback("", "v", state)).rejects.toThrow(
      ValidationError
    );
  });
});

describe("date and time picker results", () => {
  it.each([
    ["date", { date: "2026-10-09" }, "2026-10-09"],
    ["time", { time: "06:15" }, "06:15"],
    ["datetime", { datetime: "2026-10-09T06:15" }, "2026-10-09T06:15"],
  ])(
    "reports a %s pick as the value of a value-less action",
    async (_, params, picked) => {
      const data = await encodePostbackData("due", undefined, null);

      expect(await decodePostbackData(data, null, params)).toEqual({
        actionId: "due",
        params,
        value: picked,
      });
    }
  );

  it("keeps an encoded value over the pick, with the pick still in params", async () => {
    const data = await encodePostbackData("due", "explicit", null);
    const params = { date: "2026-10-09" };

    expect(await decodePostbackData(data, null, params)).toEqual({
      actionId: "due",
      params,
      value: "explicit",
    });
  });

  it("passes params through for parked payloads", async () => {
    const { state } = createFakeState();
    const data = await encodePostbackData("due", undefined, state);
    const parked = await encodePostbackData("due", THAI_2000, state);
    const params = { datetime: "2026-10-09T06:15" };

    expect(await decodePostbackData(data, state, params)).toMatchObject({
      params,
      value: "2026-10-09T06:15",
    });
    expect(await decodePostbackData(parked, state, params)).toEqual({
      actionId: "due",
      params,
      value: THAI_2000,
    });
  });

  it("reports the pick for a picker with empty data", async () => {
    const params = { date: "2026-10-09" };

    expect(await decodePostbackData("", null, params)).toEqual({
      actionId: "line_postback",
      params,
      value: "2026-10-09",
    });
  });
});

describe("foreign postbacks", () => {
  it("passes rich menu data through untouched", async () => {
    expect(await decodePostbackData("richmenu-open-help", null)).toEqual({
      actionId: "richmenu-open-help",
      value: "richmenu-open-help",
    });
  });

  it("passes LIFF-style query data through untouched", async () => {
    expect(await decodePostbackData("action=buy&itemid=111", null)).toEqual({
      actionId: "action=buy&itemid=111",
      value: "action=buy&itemid=111",
    });
  });

  it("keeps the raw data as the value and the pick in params", async () => {
    const params = { datetime: "2017-12-25T01:00" };

    expect(await decodePostbackData("storeId=12345", null, params)).toEqual({
      actionId: "storeId=12345",
      params,
      value: "storeId=12345",
    });
  });

  it("carries rich menu switch results in params", async () => {
    const params = {
      newRichMenuAliasId: "richmenu-alias-b",
      status: "SUCCESS",
    };

    expect(
      await decodePostbackData("richmenu-changed-to-b", null, params)
    ).toEqual({
      actionId: "richmenu-changed-to-b",
      params,
      value: "richmenu-changed-to-b",
    });
  });

  it.each([
    "chat:{not json",
    "chat:null",
    'chat:"text"',
    "chat:[1,2]",
    'chat:{"a":5}',
    'chat:{"a":""}',
    'chat:{"v":"orphan"}',
  ])("falls back to passthrough on the malformed payload %s", async (data) => {
    expect(await decodePostbackData(data, null)).toEqual({
      actionId: data,
      value: data,
    });
  });

  it("ignores a non-string value inside an otherwise valid payload", async () => {
    expect(
      await decodePostbackData('chat:{"a":"approve","v":5}', null)
    ).toEqual({
      actionId: "approve",
      value: undefined,
    });
  });

  it("handles an absent data string", async () => {
    expect(await decodePostbackData(undefined, null)).toEqual({
      actionId: "line_postback",
      value: undefined,
    });
  });
});
