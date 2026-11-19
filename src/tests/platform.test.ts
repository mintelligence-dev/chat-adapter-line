import {
  AdapterRateLimitError,
  NetworkError,
  ValidationError,
} from "@chat-adapter/shared";
import { createMockLogger, createMockState } from "@chat-adapter/tests";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LineApiOptions } from "../api";
import { LineApiError, LineRateLimitError } from "../errors";
import {
  cancelDefaultRichMenu,
  DEFAULT_LOADING_SECONDS,
  DEFAULT_PROFILE_MISS_TTL_MS,
  DEFAULT_PROFILE_TTL_MS,
  FOLLOWER_IDS_PAGE_LIMIT,
  getBotInfo,
  getDefaultRichMenuId,
  getGroupSummary,
  getMemberCount,
  getMessageQuota,
  getRichMenuIdOfUser,
  getWebhookEndpoint,
  issueLinkToken,
  iterateFollowerIds,
  iterateMemberIds,
  LineProfileCache,
  type LineProfileCacheOptions,
  LOADING_SECONDS_MAX,
  LOADING_SECONDS_MIN,
  leaveChat,
  linkRichMenuToUser,
  linkRichMenuToUsers,
  markAsReadByToken,
  memberProfileKey,
  normalizeLoadingSeconds,
  RICH_MENU_BULK_LIMIT,
  setDefaultRichMenu,
  showLoadingAnimation,
  testWebhookEndpoint,
  unlinkRichMenuFromUser,
  unlinkRichMenuFromUsers,
  userProfileKey,
  validateMessages,
} from "../platform";
import type {
  LineOutboundMessage,
  LineSource,
  LineStateAdapter,
} from "../types";

const TOKEN = "test-access-token";
const API: LineApiOptions = {
  apiUrl: "https://api.line.me",
  channelAccessToken: TOKEN,
};
const USER = "U4af4980629a1b2c3d4e5f60718293a4b";
const GROUP = "Ca56f94637c4a1b2c3d4e5f60718293a4";
const ROOM = "Rb1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6";
const RICH_MENU = "richmenu-88c05ef6921ae53f8b58a25f3a65faf7";

// ---------------------------------------------------------------------------
// fetch stub
// ---------------------------------------------------------------------------

type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

const fetchMock = vi.fn<FetchFn>();

/** One request, decoded the way LINE would read it. */
interface SentRequest {
  body: unknown;
  headers: Record<string, string>;
  method: string;
  path: string;
  query: Record<string, string>;
}

function decode(input: string, init: RequestInit): SentRequest {
  const url = new URL(input);
  return {
    body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
    headers: (init.headers ?? {}) as Record<string, string>,
    method: init.method ?? "GET",
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
  };
}

/** Every request sent so far, in order. */
function sent(): SentRequest[] {
  return fetchMock.mock.calls.map(([input, init]) => decode(input, init));
}

/** The single request sent; throws when there were none or several. */
function onlyRequest(): SentRequest {
  const requests = sent();
  if (requests.length !== 1) {
    throw new Error(`Expected one request, got ${requests.length}`);
  }
  return requests[0] as SentRequest;
}

/** Answer requests by `"METHOD /path"`; anything unrouted rejects. */
function serve(routes: Record<string, (request: SentRequest) => Response>) {
  fetchMock.mockImplementation((input, init) => {
    const request = decode(input, init);
    const handler = routes[`${request.method} ${request.path}`];
    return handler
      ? Promise.resolve(handler(request))
      : Promise.reject(
          new Error(`Unexpected request: ${request.method} ${request.path}`)
        );
  });
}

/** JSON response. Built per request because a body can be read only once. */
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    headers: {
      "content-type": "application/json",
      "x-line-request-id": "req-1",
    },
    status,
  });

/** LINE error response. */
const lineError = (
  status: number,
  message: string,
  details?: Array<{ message?: string; property?: string }>
): Response => json(details ? { details, message } : { message }, status);

const RATE_LIMIT_MESSAGE =
  "The API rate limit has been exceeded. Try again later.";

/** LINE's 429, with the `Retry-After` a proxy might add. */
const rateLimited = (retryAfter?: string): Response =>
  new Response(JSON.stringify({ message: RATE_LIMIT_MESSAGE }), {
    headers: {
      "content-type": "application/json",
      "x-line-request-id": "req-429",
      ...(retryAfter === undefined ? {} : { "retry-after": retryAfter }),
    },
    status: 429,
  });

/**
 * The parts of a request these tests check: method, path, query, body, and
 * the auth and content-type headers. Throws when there is no request.
 */
function requestSummary(request: SentRequest | undefined) {
  if (!request) {
    throw new Error("The expected request was not sent");
  }
  return {
    authorization: request.headers.Authorization,
    body: request.body,
    contentType: request.headers["Content-Type"],
    method: request.method,
    path: request.path,
    query: request.query,
  };
}

/**
 * {@link requestSummary} of a well-formed request: the bearer token, no
 * query unless given, and a JSON content type exactly when there is a body.
 */
function expectedSummary(expected: {
  body?: unknown;
  method: "DELETE" | "GET" | "POST";
  path: string;
  query?: Record<string, string>;
}) {
  return {
    authorization: `Bearer ${TOKEN}`,
    body: expected.body,
    contentType: expected.body === undefined ? undefined : "application/json",
    method: expected.method,
    path: expected.path,
    query: expected.query ?? {},
  };
}

async function collect(ids: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const id of ids) {
    out.push(id);
  }
  return out;
}

/** `count` distinct, well-formed user IDs. */
const userIds = (count: number): string[] =>
  Array.from(
    { length: count },
    (_, index) => `U${String(index).padStart(32, "0")}`
  );

beforeEach(() => {
  fetchMock.mockReset();
  serve({});
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Request plumbing
// ---------------------------------------------------------------------------

describe("request plumbing", () => {
  it("encodes IDs so an ID cannot reach another endpoint", async () => {
    serve({
      "GET /v2/bot/user/U1%2F..%2F..%2Finfo/richmenu": () =>
        lineError(404, "the user has no richmenu"),
    });

    await expect(getRichMenuIdOfUser(API, "U1/../../info")).resolves.toBeNull();
    expect(onlyRequest().path).toBe(
      "/v2/bot/user/U1%2F..%2F..%2Finfo/richmenu"
    );
  });

  it.each(["", ".", ".."])(
    "rejects the ID %j before sending anything",
    async (id) => {
      await expect(getGroupSummary(API, id)).rejects.toBeInstanceOf(
        ValidationError
      );
      await expect(leaveChat(API, "room", id)).rejects.toBeInstanceOf(
        ValidationError
      );
      await expect(issueLinkToken(API, id)).rejects.toBeInstanceOf(
        ValidationError
      );
      await expect(setDefaultRichMenu(API, id)).rejects.toBeInstanceOf(
        ValidationError
      );
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("asks a token provider for every request", async () => {
    serve({ "GET /v2/bot/info": () => json({}) });

    await getBotInfo({
      apiUrl: "https://api.line.me",
      getChannelAccessToken: () => Promise.resolve("rotated-token"),
    });

    expect(onlyRequest().headers.Authorization).toBe("Bearer rotated-token");
  });

  it("treats an empty 2xx body as a protocol failure", async () => {
    serve({ "GET /v2/bot/info": () => new Response(null, { status: 200 }) });

    await expect(getBotInfo(API)).rejects.toBeInstanceOf(NetworkError);
  });
});

// ---------------------------------------------------------------------------
// Groups, rooms, and the bot
// ---------------------------------------------------------------------------

describe("group and room APIs", () => {
  it("gets a group summary", async () => {
    const summary = {
      groupId: GROUP,
      groupName: "Group name",
      pictureUrl: "https://profile.line-scdn.net/abcdefghijklmn",
    };
    serve({ [`GET /v2/bot/group/${GROUP}/summary`]: () => json(summary) });

    await expect(getGroupSummary(API, GROUP)).resolves.toEqual(summary);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({
        method: "GET",
        path: `/v2/bot/group/${GROUP}/summary`,
      })
    );
  });

  it("reports a group the bot is not in as NOT_FOUND", async () => {
    serve({
      [`GET /v2/bot/group/${GROUP}/summary`]: () => lineError(404, "Not found"),
    });

    await expect(getGroupSummary(API, GROUP)).rejects.toMatchObject({
      code: "NOT_FOUND",
      status: 404,
    });
  });

  it.each([
    ["group", GROUP, `/v2/bot/group/${GROUP}/members/count`],
    ["room", ROOM, `/v2/bot/room/${ROOM}/members/count`],
  ] as const)("counts the members of a %s", async (sourceType, id, path) => {
    serve({ [`GET ${path}`]: () => json({ count: 3 }) });

    await expect(getMemberCount(API, sourceType, id)).resolves.toBe(3);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({ method: "GET", path })
    );
  });

  it.each([
    ["group", GROUP, `/v2/bot/group/${GROUP}/leave`],
    ["room", ROOM, `/v2/bot/room/${ROOM}/leave`],
  ] as const)(
    "leaves a %s with a body-less POST",
    async (sourceType, id, path) => {
      serve({ [`POST ${path}`]: () => json({}) });

      await leaveChat(API, sourceType, id);
      expect(requestSummary(onlyRequest())).toEqual(
        expectedSummary({ method: "POST", path })
      );
    }
  );

  it("rejects 1:1 sources, which have no member or leave APIs", async () => {
    const user = "user" as "group";

    await expect(getMemberCount(API, user, USER)).rejects.toBeInstanceOf(
      ValidationError
    );
    await expect(leaveChat(API, user, USER)).rejects.toBeInstanceOf(
      ValidationError
    );
    expect(() => iterateMemberIds(API, user, USER)).toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gets the bot's own info", async () => {
    const info = {
      basicId: "@216ru",
      chatMode: "chat",
      displayName: "Example name",
      markAsReadMode: "manual",
      pictureUrl: "https://obs.line-apps.com/example",
      userId: "Ub9952f8",
    };
    serve({ "GET /v2/bot/info": () => json(info) });

    await expect(getBotInfo(API)).resolves.toEqual(info);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({ method: "GET", path: "/v2/bot/info" })
    );
  });
});

// ---------------------------------------------------------------------------
// Loading animation and read receipts
// ---------------------------------------------------------------------------

describe("normalizeLoadingSeconds", () => {
  it.each([
    [0, 5],
    [1, 5],
    [5, 5],
    [6, 10],
    [12.5, 15],
    [20, 20],
    [21, 25],
    [59, 60],
    [60, 60],
    [61, 60],
    [3600, 60],
    [-10, 5],
    [Number.POSITIVE_INFINITY, 60],
    [Number.NEGATIVE_INFINITY, 5],
  ])("snaps %d seconds to %d", (input, expected) => {
    expect(normalizeLoadingSeconds(input)).toBe(expected);
  });

  it("always lands on a value LINE accepts, never shorter than asked", () => {
    for (let seconds = -5; seconds <= 70; seconds += 0.5) {
      const value = normalizeLoadingSeconds(seconds);
      expect(value % 5).toBe(0);
      expect(value).toBeGreaterThanOrEqual(LOADING_SECONDS_MIN);
      expect(value).toBeLessThanOrEqual(LOADING_SECONDS_MAX);
      expect(value).toBeGreaterThanOrEqual(
        Math.min(seconds, LOADING_SECONDS_MAX)
      );
    }
  });

  it("rejects NaN, which has no nearest valid duration", () => {
    expect(() => normalizeLoadingSeconds(Number.NaN)).toThrow(ValidationError);
    expect(() => normalizeLoadingSeconds("20" as unknown as number)).toThrow(
      ValidationError
    );
  });
});

describe("showLoadingAnimation", () => {
  const path = "/v2/bot/chat/loading/start";

  it("starts the animation with normalized seconds", async () => {
    serve({ [`POST ${path}`]: () => json({}, 202) });

    await showLoadingAnimation(API, USER, 21);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({
        body: { chatId: USER, loadingSeconds: 25 },
        method: "POST",
        path,
      })
    );
  });

  it("defaults to LINE's 20 seconds", async () => {
    serve({ [`POST ${path}`]: () => json({}, 202) });

    await showLoadingAnimation(API, USER);
    expect(DEFAULT_LOADING_SECONDS).toBe(20);
    expect(onlyRequest().body).toEqual({ chatId: USER, loadingSeconds: 20 });
  });

  it.each([GROUP, ROOM, ""])(
    "refuses non-user chat %j without a request",
    async (chatId) => {
      await expect(showLoadingAnimation(API, chatId)).rejects.toBeInstanceOf(
        ValidationError
      );
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("surfaces LINE's 400", async () => {
    serve({
      [`POST ${path}`]: () =>
        lineError(400, "The value for the 'chatId' parameter is invalid"),
    });

    await expect(showLoadingAnimation(API, USER)).rejects.toBeInstanceOf(
      LineApiError
    );
  });
});

describe("markAsReadByToken", () => {
  const path = "/v2/bot/chat/markAsRead";

  it("posts the token to /v2/bot/chat/markAsRead", async () => {
    serve({ [`POST ${path}`]: () => json({}) });

    await markAsReadByToken(API, "nz0x74mZT2mRn");
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({
        body: { markAsReadToken: "nz0x74mZT2mRn" },
        method: "POST",
        path,
      })
    );
  });

  it("rejects an empty token without a request", async () => {
    await expect(markAsReadByToken(API, "")).rejects.toBeInstanceOf(
      ValidationError
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces LINE's rejection of a foreign token", async () => {
    const message =
      "Invalid markAsReadToken. Tokens must be used by the bot that received them via Webhook.";
    serve({ [`POST ${path}`]: () => lineError(400, message) });

    await expect(markAsReadByToken(API, "foreign")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      providerMessage: message,
    });
  });
});

// ---------------------------------------------------------------------------
// Account linking and quota
// ---------------------------------------------------------------------------

describe("issueLinkToken", () => {
  it("issues a token with a body-less POST", async () => {
    serve({
      [`POST /v2/bot/user/${USER}/linkToken`]: () =>
        json({ linkToken: "NMZTNuVrPTqlr2IF8Bnymkb7rXfYv5EY" }),
    });

    await expect(issueLinkToken(API, USER)).resolves.toBe(
      "NMZTNuVrPTqlr2IF8Bnymkb7rXfYv5EY"
    );
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({
        method: "POST",
        path: `/v2/bot/user/${USER}/linkToken`,
      })
    );
  });
});

describe("getMessageQuota", () => {
  function serveQuota(quota: unknown, totalUsage: number) {
    serve({
      "GET /v2/bot/message/quota": () => json(quota),
      "GET /v2/bot/message/quota/consumption": () => json({ totalUsage }),
    });
  }

  it("combines the target limit with this month's usage", async () => {
    serveQuota({ type: "limited", value: 1000 }, 500);

    await expect(getMessageQuota(API)).resolves.toStrictEqual({
      limit: 1000,
      remaining: 500,
      type: "limited",
      used: 500,
    });
    const requests = sent();
    expect(requests.map((request) => request.path).sort()).toEqual([
      "/v2/bot/message/quota",
      "/v2/bot/message/quota/consumption",
    ]);
    for (const request of requests) {
      expect(requestSummary(request)).toEqual(
        expectedSummary({ method: "GET", path: request.path })
      );
    }
  });

  it("never reports a negative remainder", async () => {
    serveQuota({ type: "limited", value: 100 }, 130);

    await expect(getMessageQuota(API)).resolves.toMatchObject({
      remaining: 0,
      used: 130,
    });
  });

  it("reports usage alone when no target limit is set", async () => {
    serveQuota({ type: "none" }, 42);

    await expect(getMessageQuota(API)).resolves.toStrictEqual({
      type: "none",
      used: 42,
    });
  });

  it("tolerates a limited quota that arrives without a value", async () => {
    serveQuota({ type: "limited" }, 7);

    await expect(getMessageQuota(API)).resolves.toStrictEqual({
      type: "limited",
      used: 7,
    });
  });

  it("fails when either request fails", async () => {
    serve({
      "GET /v2/bot/message/quota": () => json({ type: "none" }),
      "GET /v2/bot/message/quota/consumption": () =>
        lineError(500, "Internal server error"),
    });

    await expect(getMessageQuota(API)).rejects.toBeInstanceOf(LineApiError);
  });
});

// ---------------------------------------------------------------------------
// Follower and member listings
// ---------------------------------------------------------------------------

describe("iterateFollowerIds", () => {
  const path = "/v2/bot/followers/ids";

  /** Three pages: (start) → t1 → t2 → end. */
  function serveThreePages() {
    const pages: Record<string, unknown> = {
      "": { next: "t1", userIds: ["U1", "U2"] },
      t1: { next: "t2", userIds: ["U3", "U4"] },
      t2: { userIds: ["U5"] },
    };
    serve({
      [`GET ${path}`]: (request) => json(pages[request.query.start ?? ""]),
    });
  }

  it("follows next tokens across three pages", async () => {
    serveThreePages();

    await expect(
      collect(iterateFollowerIds(API, { limit: 2 }))
    ).resolves.toEqual(["U1", "U2", "U3", "U4", "U5"]);
    const requests = sent();
    expect(requests).toHaveLength(3);
    expect(requestSummary(requests[0])).toEqual(
      expectedSummary({ method: "GET", path, query: { limit: "2" } })
    );
    expect(requestSummary(requests[1])).toEqual(
      expectedSummary({
        method: "GET",
        path,
        query: { limit: "2", start: "t1" },
      })
    );
    expect(requestSummary(requests[2])).toEqual(
      expectedSummary({
        method: "GET",
        path,
        query: { limit: "2", start: "t2" },
      })
    );
  });

  it("leaves the page size to LINE when no limit is given", async () => {
    serveThreePages();

    await collect(iterateFollowerIds(API));
    expect(sent()[0]?.query).toEqual({});
  });

  it("fetches lazily and stops when the consumer stops", async () => {
    serveThreePages();

    for await (const id of iterateFollowerIds(API)) {
      expect(id).toBe("U1");
      break;
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1, 1.5, FOLLOWER_IDS_PAGE_LIMIT + 1, Number.NaN])(
    "rejects a limit of %s before any request",
    (limit) => {
      expect(() => iterateFollowerIds(API, { limit })).toThrow(ValidationError);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("accepts the documented maximum of 1000", async () => {
    serve({ [`GET ${path}`]: () => json({ userIds: [] }) });

    await expect(
      collect(iterateFollowerIds(API, { limit: FOLLOWER_IDS_PAGE_LIMIT }))
    ).resolves.toEqual([]);
    expect(onlyRequest().query).toEqual({ limit: "1000" });
  });

  it("stops on a repeated continuation token instead of looping", async () => {
    serve({ [`GET ${path}`]: () => json({ next: "same", userIds: ["U1"] }) });

    await expect(collect(iterateFollowerIds(API))).rejects.toBeInstanceOf(
      NetworkError
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces 403 for accounts that are not verified or premium", async () => {
    serve({
      [`GET ${path}`]: () =>
        lineError(403, "Access to this API is not available for your account"),
    });

    await expect(collect(iterateFollowerIds(API))).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
    });
  });
});

describe("iterateMemberIds", () => {
  it.each([
    ["group", GROUP, `/v2/bot/group/${GROUP}/members/ids`],
    ["room", ROOM, `/v2/bot/room/${ROOM}/members/ids`],
  ] as const)("pages through %s memberIds", async (sourceType, id, path) => {
    const pages: Record<string, unknown> = {
      "": { memberIds: ["U1"], next: "m1" },
      m1: { memberIds: ["U2", "U3"], next: "m2" },
      m2: { memberIds: ["U4"] },
    };
    serve({
      [`GET ${path}`]: (request) => json(pages[request.query.start ?? ""]),
    });

    await expect(
      collect(iterateMemberIds(API, sourceType, id))
    ).resolves.toEqual(["U1", "U2", "U3", "U4"]);
    const requests = sent();
    expect(requests).toHaveLength(3);
    expect(requestSummary(requests[0])).toEqual(
      expectedSummary({ method: "GET", path })
    );
    expect(requestSummary(requests[1])).toEqual(
      expectedSummary({ method: "GET", path, query: { start: "m1" } })
    );
    expect(requestSummary(requests[2])).toEqual(
      expectedSummary({ method: "GET", path, query: { start: "m2" } })
    );
  });
});

// ---------------------------------------------------------------------------
// Message validation
// ---------------------------------------------------------------------------

describe("validateMessages", () => {
  const messages: LineOutboundMessage[] = [
    { text: "Hello, world", type: "text" },
  ];

  it.each(["reply", "push", "multicast", "narrowcast", "broadcast"] as const)(
    "validates against /v2/bot/message/validate/%s",
    async (kind) => {
      const path = `/v2/bot/message/validate/${kind}`;
      serve({ [`POST ${path}`]: () => json({}) });

      await validateMessages(API, kind, messages);
      expect(requestSummary(onlyRequest())).toEqual(
        expectedSummary({
          body: { messages },
          method: "POST",
          path,
        })
      );
    }
  );

  it("surfaces LINE's verdict with property-level details", async () => {
    const details = [
      {
        message: "Length must be between 0 and 5000",
        property: "messages[0].text",
      },
    ];
    serve({
      "POST /v2/bot/message/validate/push": () =>
        lineError(400, "The request body has 1 error(s)", details),
    });

    const error = await validateMessages(API, "push", [
      { text: "x".repeat(5001), type: "text" },
    ]).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(LineApiError);
    expect(error).toMatchObject({
      code: "VALIDATION_ERROR",
      details,
      status: 400,
    });
  });

  it.each([0, 6])(
    "leaves the count check for %d messages to LINE",
    async (count) => {
      const details = [
        { message: "Size must be between 1 and 5", property: "messages" },
      ];
      serve({
        "POST /v2/bot/message/validate/reply": () =>
          lineError(400, "The request body has 1 error(s)", details),
      });
      const batch: LineOutboundMessage[] = Array.from(
        { length: count },
        (_, index) => ({ text: `message ${index}`, type: "text" })
      );

      await expect(validateMessages(API, "reply", batch)).rejects.toMatchObject(
        { details, status: 400 }
      );
      expect(onlyRequest().body).toEqual({ messages: batch });
    }
  );

  it("rejects a non-array without a request", async () => {
    await expect(
      validateMessages(API, "push", {} as unknown as LineOutboundMessage[])
    ).rejects.toBeInstanceOf(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown kind instead of building a path from it", async () => {
    await expect(
      validateMessages(API, "../push" as "push", messages)
    ).rejects.toBeInstanceOf(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Rich menus
// ---------------------------------------------------------------------------

describe("per-user rich menus", () => {
  const userMenuPath = `/v2/bot/user/${USER}/richmenu`;

  it("links a menu to a user with a body-less POST", async () => {
    const path = `${userMenuPath}/${RICH_MENU}`;
    serve({ [`POST ${path}`]: () => json({}) });

    await linkRichMenuToUser(API, USER, RICH_MENU);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({ method: "POST", path })
    );
  });

  it("unlinks a user's menu with DELETE", async () => {
    serve({ [`DELETE ${userMenuPath}`]: () => json({}) });

    await unlinkRichMenuFromUser(API, USER);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({ method: "DELETE", path: userMenuPath })
    );
  });

  it("gets the menu linked to a user", async () => {
    serve({ [`GET ${userMenuPath}`]: () => json({ richMenuId: RICH_MENU }) });

    await expect(getRichMenuIdOfUser(API, USER)).resolves.toBe(RICH_MENU);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({ method: "GET", path: userMenuPath })
    );
  });

  it("returns null when no menu is linked (404)", async () => {
    serve({
      [`GET ${userMenuPath}`]: () => lineError(404, "the user has no richmenu"),
    });

    await expect(getRichMenuIdOfUser(API, USER)).resolves.toBeNull();
  });

  it("propagates failures other than 404", async () => {
    serve({ [`GET ${userMenuPath}`]: () => lineError(500, "Internal error") });

    await expect(getRichMenuIdOfUser(API, USER)).rejects.toMatchObject({
      status: 500,
    });
  });

  it("propagates a 429 instead of reading it as no menu", async () => {
    serve({ [`GET ${userMenuPath}`]: () => rateLimited() });

    const error = await getRichMenuIdOfUser(API, USER).catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(AdapterRateLimitError);
    expect(error).toBeInstanceOf(LineRateLimitError);
  });
});

describe("bulk rich menu links", () => {
  const linkPath = "/v2/bot/richmenu/bulk/link";
  const unlinkPath = "/v2/bot/richmenu/bulk/unlink";
  const idsOf = (request: SentRequest): string[] =>
    (request.body as { userIds: string[] }).userIds;

  it("links in sequential chunks of 500", async () => {
    serve({ [`POST ${linkPath}`]: () => json({}, 202) });
    const users = userIds(1201);

    await linkRichMenuToUsers(API, RICH_MENU, users);

    const requests = sent();
    expect(RICH_MENU_BULK_LIMIT).toBe(500);
    expect(requests.map((request) => idsOf(request).length)).toEqual([
      500, 500, 201,
    ]);
    expect(requests.flatMap(idsOf)).toEqual(users);
    for (const request of requests) {
      expect(requestSummary(request)).toEqual(
        expectedSummary({
          body: { richMenuId: RICH_MENU, userIds: idsOf(request) },
          method: "POST",
          path: linkPath,
        })
      );
    }
  });

  it("sends exactly 500 users in one request", async () => {
    serve({ [`POST ${linkPath}`]: () => json({}, 202) });

    await linkRichMenuToUsers(API, RICH_MENU, userIds(500));
    expect(idsOf(onlyRequest())).toHaveLength(500);
  });

  it("drops duplicate user IDs", async () => {
    serve({ [`POST ${linkPath}`]: () => json({}, 202) });
    const [first = "", second = ""] = userIds(2);

    await linkRichMenuToUsers(API, RICH_MENU, [first, second, first]);
    expect(idsOf(onlyRequest())).toEqual([first, second]);
  });

  it("sends nothing for an empty list", async () => {
    await linkRichMenuToUsers(API, RICH_MENU, []);
    await unlinkRichMenuFromUsers(API, []);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires a rich menu ID", async () => {
    await expect(linkRichMenuToUsers(API, "", [USER])).rejects.toBeInstanceOf(
      ValidationError
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops at the first chunk LINE rejects", async () => {
    let calls = 0;
    serve({
      [`POST ${linkPath}`]: () => {
        calls += 1;
        return calls === 2
          ? lineError(400, "The request body has 1 error(s)", [
              { message: "invalid richMenuId", property: "richMenuId" },
            ])
          : json({}, 202);
      },
    });

    await expect(
      linkRichMenuToUsers(API, RICH_MENU, userIds(1500))
    ).rejects.toBeInstanceOf(LineApiError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("unlinks in chunks of 500 without a rich menu ID", async () => {
    serve({ [`POST ${unlinkPath}`]: () => json({}, 202) });
    const users = userIds(501);

    await unlinkRichMenuFromUsers(API, users);

    const requests = sent();
    expect(requests.map((request) => idsOf(request).length)).toEqual([500, 1]);
    expect(requests.flatMap(idsOf)).toEqual(users);
    for (const request of requests) {
      expect(requestSummary(request)).toEqual(
        expectedSummary({
          body: { userIds: idsOf(request) },
          method: "POST",
          path: unlinkPath,
        })
      );
    }
  });
});

describe("default rich menu", () => {
  const path = "/v2/bot/user/all/richmenu";

  it("sets the default menu with a body-less POST", async () => {
    serve({ [`POST ${path}/${RICH_MENU}`]: () => json({}) });

    await setDefaultRichMenu(API, RICH_MENU);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({
        method: "POST",
        path: `${path}/${RICH_MENU}`,
      })
    );
  });

  it("gets the default menu ID", async () => {
    serve({ [`GET ${path}`]: () => json({ richMenuId: RICH_MENU }) });

    await expect(getDefaultRichMenuId(API)).resolves.toBe(RICH_MENU);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({ method: "GET", path })
    );
  });

  it("returns null when no default is set (404)", async () => {
    serve({ [`GET ${path}`]: () => lineError(404, "no default richmenu") });

    await expect(getDefaultRichMenuId(API)).resolves.toBeNull();
  });

  it("throws when another channel owns the default (403)", async () => {
    serve({
      [`GET ${path}`]: () =>
        lineError(403, "the richmenu is owned by another channel"),
    });

    await expect(getDefaultRichMenuId(API)).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      status: 403,
    });
  });

  it("cancels the default menu with DELETE", async () => {
    serve({ [`DELETE ${path}`]: () => json({}) });

    await cancelDefaultRichMenu(API);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({ method: "DELETE", path })
    );
  });
});

// ---------------------------------------------------------------------------
// Webhook diagnostics
// ---------------------------------------------------------------------------

describe("webhook diagnostics", () => {
  const testPath = "/v2/bot/channel/webhook/test";
  const result = {
    detail: "200",
    reason: "OK",
    statusCode: 200,
    success: true,
    timestamp: "2020-09-30T05:38:20.031Z",
  };

  it("gets the webhook endpoint", async () => {
    const endpoint = { active: true, endpoint: "https://example.com/test" };
    serve({ "GET /v2/bot/channel/webhook/endpoint": () => json(endpoint) });

    await expect(getWebhookEndpoint(API)).resolves.toEqual(endpoint);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({
        method: "GET",
        path: "/v2/bot/channel/webhook/endpoint",
      })
    );
  });

  it("tests the configured endpoint with an empty JSON object", async () => {
    serve({ [`POST ${testPath}`]: () => json(result) });

    await expect(testWebhookEndpoint(API)).resolves.toEqual(result);
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({ body: {}, method: "POST", path: testPath })
    );
  });

  it("tests a given endpoint", async () => {
    serve({ [`POST ${testPath}`]: () => json(result) });

    await testWebhookEndpoint(API, "https://example.com/webhook");
    expect(requestSummary(onlyRequest())).toEqual(
      expectedSummary({
        body: { endpoint: "https://example.com/webhook" },
        method: "POST",
        path: testPath,
      })
    );
  });

  it("accepts a 500-character HTTPS URL", async () => {
    serve({ [`POST ${testPath}`]: () => json(result) });
    const endpoint = `https://example.com/${"a".repeat(480)}`;

    expect(endpoint).toHaveLength(500);
    await testWebhookEndpoint(API, endpoint);
    expect(onlyRequest().body).toEqual({ endpoint });
  });

  it.each([
    "http://example.com/webhook",
    "not a url",
    `https://example.com/${"a".repeat(481)}`,
  ])("rejects %s without a request", async (endpoint) => {
    await expect(testWebhookEndpoint(API, endpoint)).rejects.toBeInstanceOf(
      ValidationError
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Profile cache
// ---------------------------------------------------------------------------

describe("profile cache keys", () => {
  it("namespaces keys under line:profile", () => {
    expect(userProfileKey(USER)).toBe(`line:profile:user:${USER}`);
    expect(memberProfileKey("group", GROUP, USER)).toBe(
      `line:profile:group:${GROUP}:${USER}`
    );
    expect(memberProfileKey("room", ROOM, USER)).toBe(
      `line:profile:room:${ROOM}:${USER}`
    );
  });
});

describe("LineProfileCache", () => {
  const START = 1_700_000_000_000;
  const profilePath = `/v2/bot/profile/${USER}`;
  const PROFILE = {
    displayName: "LINE taro",
    language: "en",
    pictureUrl: "https://profile.line-scdn.net/ch/v2/p/uf9da5ee2b",
    statusMessage: "Hello, LINE!",
    userId: USER,
  };
  const AUTHOR = {
    displayName: PROFILE.displayName,
    pictureUrl: PROFILE.pictureUrl,
  };

  function createCache(
    getState: () => LineStateAdapter | null,
    overrides: Partial<LineProfileCacheOptions> = {}
  ) {
    let clock = START;
    const logger = createMockLogger();
    const cache = new LineProfileCache({
      api: API,
      getState,
      logger,
      now: () => clock,
      ...overrides,
    });
    return {
      advance: (ms: number) => {
        clock += ms;
      },
      cache,
      logger,
    };
  }

  function serveProfile(respond: () => Response = () => json(PROFILE)) {
    serve({ [`GET ${profilePath}`]: respond });
  }

  describe("getUserProfile", () => {
    it("fetches once, then answers from state with a 24 h TTL", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state);
      serveProfile();

      await expect(cache.getUserProfile(USER)).resolves.toEqual(PROFILE);
      await expect(cache.getUserProfile(USER)).resolves.toEqual(PROFILE);

      expect(requestSummary(onlyRequest())).toEqual(
        expectedSummary({ method: "GET", path: profilePath })
      );
      expect(DEFAULT_PROFILE_TTL_MS).toBe(86_400_000);
      expect(state.set).toHaveBeenCalledWith(
        `line:profile:user:${USER}`,
        { expiresAt: START + DEFAULT_PROFILE_TTL_MS, profile: PROFILE },
        DEFAULT_PROFILE_TTL_MS
      );
    });

    it("refetches once the TTL has passed, even if state kept the key", async () => {
      const state = createMockState();
      const { advance, cache } = createCache(() => state);
      serveProfile();

      await cache.getUserProfile(USER);
      advance(DEFAULT_PROFILE_TTL_MS - 1);
      await cache.getUserProfile(USER);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      advance(1);
      await cache.getUserProfile(USER);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("honours a custom ttlMs", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state, { ttlMs: 60_000 });
      serveProfile();

      await cache.getUserProfile(USER);
      expect(state.set).toHaveBeenCalledWith(
        userProfileKey(USER),
        expect.objectContaining({ expiresAt: START + 60_000 }),
        60_000
      );
    });

    it("remembers a 404 as a miss for ten minutes", async () => {
      const state = createMockState();
      const { advance, cache } = createCache(() => state);
      let blocked = true;
      serveProfile(() =>
        blocked ? lineError(404, "Not found") : json(PROFILE)
      );

      await expect(cache.getUserProfile(USER)).resolves.toBeNull();
      expect(DEFAULT_PROFILE_MISS_TTL_MS).toBe(600_000);
      expect(state.set).toHaveBeenCalledWith(
        userProfileKey(USER),
        { expiresAt: START + DEFAULT_PROFILE_MISS_TTL_MS, profile: null },
        DEFAULT_PROFILE_MISS_TTL_MS
      );

      // The user unblocks the bot, but the miss is still cached.
      blocked = false;
      await expect(cache.getUserProfile(USER)).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      advance(DEFAULT_PROFILE_MISS_TTL_MS);
      await expect(cache.getUserProfile(USER)).resolves.toEqual(PROFILE);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("honours a custom missTtlMs", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state, { missTtlMs: 5000 });
      serveProfile(() => lineError(404, "Not found"));

      await cache.getUserProfile(USER);
      expect(state.set).toHaveBeenCalledWith(
        userProfileKey(USER),
        { expiresAt: START + 5000, profile: null },
        5000
      );
    });

    it.each([
      ["a 500", () => lineError(500, "Internal server error"), LineApiError],
      ["a 429", () => rateLimited(), LineRateLimitError],
      ["a 401", () => lineError(401, "Authentication failed"), LineApiError],
    ])("does not cache %s", async (_label, failure, errorClass) => {
      const state = createMockState();
      const { cache } = createCache(() => state);
      serveProfile(failure);

      await expect(cache.getUserProfile(USER)).rejects.toBeInstanceOf(
        errorClass
      );
      expect(state.set).not.toHaveBeenCalled();

      serveProfile();
      await expect(cache.getUserProfile(USER)).resolves.toEqual(PROFILE);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([
      [undefined, undefined],
      ["7", 7],
    ])(
      "surfaces a 429 as the shared AdapterRateLimitError (Retry-After %j)",
      async (header, retryAfter) => {
        const state = createMockState();
        const { cache } = createCache(() => state);
        serveProfile(() => rateLimited(header));

        const error = await cache
          .getUserProfile(USER)
          .catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(AdapterRateLimitError);
        expect(error).toBeInstanceOf(LineRateLimitError);
        expect(error).toMatchObject({
          code: "RATE_LIMITED",
          path: profilePath,
          providerMessage: RATE_LIMIT_MESSAGE,
          requestId: "req-429",
          status: 429,
        });
        expect((error as LineRateLimitError).retryAfter).toBe(retryAfter);
        expect(state.set).not.toHaveBeenCalled();
      }
    );

    it("does not cache a network failure", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state);
      fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));

      await expect(cache.getUserProfile(USER)).rejects.toBeInstanceOf(
        NetworkError
      );
      expect(state.set).not.toHaveBeenCalled();
    });

    it("shares cached profiles between instances through state", async () => {
      const state = createMockState();
      serveProfile();

      await createCache(() => state).cache.getUserProfile(USER);
      await expect(
        createCache(() => state).cache.getUserProfile(USER)
      ).resolves.toEqual(PROFILE);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("ignores malformed state entries", async () => {
      const state = createMockState();
      state.cache.set(userProfileKey(USER), { displayName: "old shape" });
      const { cache } = createCache(() => state);
      serveProfile();

      await expect(cache.getUserProfile(USER)).resolves.toEqual(PROFILE);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("keeps answering when the state adapter fails", async () => {
      const state = createMockState();
      vi.mocked(state.get).mockRejectedValue(new Error("redis down"));
      vi.mocked(state.set).mockRejectedValue(new Error("redis down"));
      const { cache, logger } = createCache(() => state);
      serveProfile();

      await expect(cache.getUserProfile(USER)).resolves.toEqual(PROFILE);
      expect(logger.warn).toHaveBeenCalledWith(
        "LINE profile cache read failed",
        expect.objectContaining({ error: "redis down" })
      );
      expect(logger.warn).toHaveBeenCalledWith(
        "LINE profile cache write failed",
        expect.objectContaining({ error: "redis down" })
      );
    });

    it("shares one request between concurrent lookups", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state);
      serveProfile();

      const results = await Promise.all([
        cache.getUserProfile(USER),
        cache.getUserProfile(USER),
        cache.getUserProfile(USER),
      ]);

      expect(results).toEqual([PROFILE, PROFILE, PROFILE]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("retries after a shared request failed", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state);
      serveProfile(() => lineError(500, "Internal server error"));

      const settled = await Promise.allSettled([
        cache.getUserProfile(USER),
        cache.getUserProfile(USER),
      ]);
      expect(settled.map((outcome) => outcome.status)).toEqual([
        "rejected",
        "rejected",
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      serveProfile();
      await expect(cache.getUserProfile(USER)).resolves.toEqual(PROFILE);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("rejects an empty user ID without touching state or LINE", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state);

      await expect(cache.getUserProfile("")).rejects.toBeInstanceOf(
        ValidationError
      );
      expect(state.get).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("getMemberProfile", () => {
    const member = {
      displayName: "LINE hanako",
      pictureUrl: "https://sprofile.line-scdn.net/0hHkIRkHJF",
      userId: USER,
    };

    it.each([
      ["group", GROUP, `/v2/bot/group/${GROUP}/member/${USER}`],
      ["room", ROOM, `/v2/bot/room/${ROOM}/member/${USER}`],
    ] as const)(
      "caches %s member profiles under their own key",
      async (sourceType, id, path) => {
        const state = createMockState();
        const { cache } = createCache(() => state);
        serve({ [`GET ${path}`]: () => json(member) });

        await expect(
          cache.getMemberProfile(sourceType, id, USER)
        ).resolves.toEqual(member);
        await expect(
          cache.getMemberProfile(sourceType, id, USER)
        ).resolves.toEqual(member);

        expect(requestSummary(onlyRequest())).toEqual(
          expectedSummary({ method: "GET", path })
        );
        expect(state.cache.has(memberProfileKey(sourceType, id, USER))).toBe(
          true
        );
      }
    );

    it("keeps a member miss apart from the user's own profile", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state);
      serve({
        [`GET /v2/bot/group/${GROUP}/member/${USER}`]: () =>
          lineError(404, "Not found"),
        [`GET ${profilePath}`]: () => json(PROFILE),
      });

      await expect(
        cache.getMemberProfile("group", GROUP, USER)
      ).resolves.toBeNull();
      await expect(cache.getUserProfile(USER)).resolves.toEqual(PROFILE);
    });

    it("surfaces a 429 without caching it", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state);
      const path = `/v2/bot/group/${GROUP}/member/${USER}`;
      serve({ [`GET ${path}`]: () => rateLimited("3") });

      const error = await cache
        .getMemberProfile("group", GROUP, USER)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(AdapterRateLimitError);
      expect(error).toMatchObject({ path, retryAfter: 3, status: 429 });
      expect(state.set).not.toHaveBeenCalled();
    });

    it("rejects a 1:1 source type", async () => {
      const { cache } = createCache(() => createMockState());

      await expect(
        cache.getMemberProfile("user" as "group", USER, USER)
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("without a state adapter", () => {
    it("caches in memory", async () => {
      const { cache } = createCache(() => null);
      serveProfile();

      await cache.getUserProfile(USER);
      await expect(cache.getUserProfile(USER)).resolves.toEqual(PROFILE);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("expires memory entries on the same clock", async () => {
      const { advance, cache } = createCache(() => null);
      serveProfile(() => lineError(404, "Not found"));

      await expect(cache.getUserProfile(USER)).resolves.toBeNull();
      await expect(cache.getUserProfile(USER)).resolves.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      advance(DEFAULT_PROFILE_MISS_TTL_MS);
      serveProfile();
      await expect(cache.getUserProfile(USER)).resolves.toEqual(PROFILE);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("evicts the oldest entry beyond 500 profiles", async () => {
      const { cache } = createCache(() => null);
      fetchMock.mockImplementation((input) => {
        const userId = new URL(input).pathname.split("/").pop() ?? "";
        return Promise.resolve(json({ displayName: userId, userId }));
      });
      const users = userIds(501);

      for (const userId of users) {
        await cache.getUserProfile(userId);
      }
      expect(fetchMock).toHaveBeenCalledTimes(501);

      await cache.getUserProfile(users[500] ?? "");
      expect(fetchMock).toHaveBeenCalledTimes(501);

      await cache.getUserProfile(users[0] ?? "");
      expect(fetchMock).toHaveBeenCalledTimes(502);
    });

    it("switches to state as soon as one is available", async () => {
      let state: LineStateAdapter | null = null;
      const { cache } = createCache(() => state);
      serveProfile();

      await cache.getUserProfile(USER);
      const store = createMockState();
      state = store;
      await cache.getUserProfile(USER);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(store.set).toHaveBeenCalledWith(
        userProfileKey(USER),
        expect.objectContaining({ profile: PROFILE }),
        DEFAULT_PROFILE_TTL_MS
      );
    });
  });

  describe("TTL options", () => {
    it("caches nothing when both TTLs are 0", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state, { missTtlMs: 0, ttlMs: 0 });
      serveProfile();

      await cache.getUserProfile(USER);
      await cache.getUserProfile(USER);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(state.set).not.toHaveBeenCalled();
    });

    it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
      "rejects a TTL of %s",
      (ttl) => {
        const options = {
          api: API,
          getState: () => null,
          logger: createMockLogger(),
        };
        expect(() => new LineProfileCache({ ...options, ttlMs: ttl })).toThrow(
          ValidationError
        );
        expect(
          () => new LineProfileCache({ ...options, missTtlMs: ttl })
        ).toThrow(ValidationError);
      }
    );
  });

  describe("resolveSource", () => {
    it("names a 1:1 sender from their profile", async () => {
      const { cache } = createCache(() => createMockState());
      serveProfile();

      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toStrictEqual(AUTHOR);
      expect(requestSummary(onlyRequest())).toEqual(
        expectedSummary({ method: "GET", path: profilePath })
      );
    });

    it("leaves pictureUrl out when the user has none", async () => {
      const { cache } = createCache(() => createMockState());
      serveProfile(() => json({ displayName: "No picture", userId: USER }));

      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toStrictEqual({ displayName: "No picture" });
    });

    it.each([
      [
        "group",
        { groupId: GROUP, type: "group", userId: USER },
        `/v2/bot/group/${GROUP}/member/${USER}`,
      ],
      [
        "room",
        { roomId: ROOM, type: "room", userId: USER },
        `/v2/bot/room/${ROOM}/member/${USER}`,
      ],
    ] as const)(
      "names a %s sender from their member profile",
      async (_label, source, path) => {
        const { cache } = createCache(() => createMockState());
        serve({
          [`GET ${path}`]: () =>
            json({
              displayName: "Member",
              pictureUrl: "https://p/m",
              userId: USER,
            }),
        });

        await expect(cache.resolveSource(source)).resolves.toStrictEqual({
          displayName: "Member",
          pictureUrl: "https://p/m",
        });
        expect(requestSummary(onlyRequest())).toEqual(
          expectedSummary({ method: "GET", path })
        );
      }
    );

    it.each([
      ["no source", undefined],
      ["a user source without userId", { type: "user" }],
      ["a group source without userId", { groupId: GROUP, type: "group" }],
      ["a group source without groupId", { type: "group", userId: USER }],
      ["a room source without roomId", { type: "room", userId: USER }],
    ] as const)(
      "returns null for %s without a request",
      async (_label, source) => {
        const { cache } = createCache(() => createMockState());

        await expect(
          cache.resolveSource(source as LineSource | undefined)
        ).resolves.toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
      }
    );

    it("returns null for a user who blocked the bot, without a warning", async () => {
      const { cache, logger } = createCache(() => createMockState());
      serveProfile(() => lineError(404, "Not found"));

      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toBeNull();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("logs and returns null on a 5xx, then retries on the next message", async () => {
      const state = createMockState();
      const { cache, logger } = createCache(() => state);
      serveProfile(() => lineError(500, "Internal server error"));

      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        "LINE profile lookup failed",
        expect.objectContaining({ sourceType: "user" })
      );
      expect(state.set).not.toHaveBeenCalled();

      serveProfile();
      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toStrictEqual(AUTHOR);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("returns null on a 429 and asks again on the next message", async () => {
      const state = createMockState();
      const { cache, logger } = createCache(() => state);
      serveProfile(() => rateLimited());

      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        "LINE profile lookup failed",
        expect.objectContaining({ sourceType: "user" })
      );
      expect(state.set).not.toHaveBeenCalled();

      serveProfile();
      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toStrictEqual(AUTHOR);
    });

    it("returns null when the network fails", async () => {
      const { cache } = createCache(() => createMockState());
      fetchMock.mockRejectedValue(new TypeError("fetch failed"));

      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toBeNull();
    });

    it("returns null for an unusable ID instead of throwing", async () => {
      const { cache, logger } = createCache(() => createMockState());

      await expect(
        cache.resolveSource({ groupId: "..", type: "group", userId: USER })
      ).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "LINE profile lookup failed",
        expect.objectContaining({ sourceType: "group" })
      );
    });

    it("returns null when LINE sends a profile without a name", async () => {
      const { cache } = createCache(() => createMockState());
      serveProfile(() => json({ displayName: "", userId: USER }));

      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toBeNull();
    });

    it("still resolves when the state getter throws", async () => {
      const { cache } = createCache(() => {
        throw new Error("Chat is not initialized");
      });
      serveProfile();

      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toStrictEqual(AUTHOR);
    });

    it("returns null when the access token provider throws", async () => {
      const logger = createMockLogger();
      const cache = new LineProfileCache({
        api: {
          apiUrl: "https://api.line.me",
          getChannelAccessToken: () => {
            throw new Error("vault unavailable");
          },
        },
        getState: () => null,
        logger,
      });

      await expect(
        cache.resolveSource({ type: "user", userId: USER })
      ).resolves.toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        "LINE profile lookup failed",
        expect.objectContaining({ error: "vault unavailable" })
      );
    });
  });

  describe("invalidate", () => {
    it("forgets a cached miss so a returning follower is named at once", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state);
      let blocked = true;
      serveProfile(() =>
        blocked ? lineError(404, "Not found") : json(PROFILE)
      );
      const source: LineSource = { type: "user", userId: USER };

      await expect(cache.resolveSource(source)).resolves.toBeNull();
      blocked = false;
      await cache.invalidate(source);

      expect(state.cache.has(userProfileKey(USER))).toBe(false);
      await expect(cache.resolveSource(source)).resolves.toStrictEqual(AUTHOR);
    });

    it("clears the in-memory fallback too", async () => {
      const { cache } = createCache(() => null);
      serveProfile();
      const source: LineSource = { type: "user", userId: USER };

      await cache.resolveSource(source);
      await cache.invalidate(source);
      await cache.resolveSource(source);

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("never throws when the state delete fails", async () => {
      const state = createMockState();
      vi.mocked(state.delete).mockRejectedValue(new Error("redis down"));
      const { cache, logger } = createCache(() => state);

      await expect(
        cache.invalidate({ type: "user", userId: USER })
      ).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(
        "LINE profile cache invalidation failed",
        expect.objectContaining({ error: "redis down" })
      );
    });

    it("ignores sources without a user", async () => {
      const state = createMockState();
      const { cache } = createCache(() => state);

      await cache.invalidate({ groupId: GROUP, type: "group" });
      await cache.invalidate(undefined);
      expect(state.delete).not.toHaveBeenCalled();
    });
  });
});
