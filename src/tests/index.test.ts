import {
  createMockChatInstance,
  createMockLogger,
  createMockState,
  type MockStateAdapter,
} from "@chat-adapter/tests";
import type { ChatInstance, Message } from "chat";
import { NotImplementedError } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLineAdapter,
  getLineMessageData,
  isLineMessage,
  LINE_TEXT_LIMIT,
  LineAdapter,
  type LineMessage,
  type LineRawMessage,
  linePostable,
  lineSticker,
} from "../index";
import { computeSignature } from "../signature";

const SECRET = "test-channel-secret";
const TOKEN = "test-access-token";
const BOT = "Ubot0000000000000000000000000000";
const USER = "U4af4980629a1b2c3d4e5f60718293a4b";
const GROUP = "Ca56f94637c4a1b2c3d4e5f60718293a4";
const DM = `line:${BOT}:user:${USER}`;
const GROUP_THREAD = `line:${BOT}:group:${GROUP}`;

const MISSING_CONFIG_PATTERN = /Missing LINE configuration/;
const CHANNEL_SECRET_PATTERN = /channelSecret/;
/** `X-Line-Retry-Key`: the 36 characters of a UUID. */
const RETRY_KEY_PATTERN = /^[0-9a-f-]{36}$/;
const EMPTY_PATTERN = /empty/i;
const MARK_AS_READ_TOKEN_PATTERN = /markAsReadToken/;
const MENTIONS_PATTERN = /mentions/;
const ONE_TO_ONE_PATTERN = /1:1/;
const NOT_A_USER_ID_PATTERN = /not a LINE user ID/;
const NO_LINE_USER_PATTERN = /does not name a LINE user/;
const OTHER_CHANNEL_PATTERN = /belongs to LINE channel/;

interface FetchCall {
  body: unknown;
  headers: Headers;
  method: string;
  url: string;
}

let fetchMock: ReturnType<typeof vi.fn>;

/** Every request the adapter made, with its JSON body parsed. */
const calls = (): FetchCall[] =>
  fetchMock.mock.calls.map(([url, init]) => ({
    body: init?.body ? JSON.parse(init.body as string) : undefined,
    headers: new Headers(init?.headers as Record<string, string>),
    method: (init?.method as string) ?? "GET",
    url: String(url),
  }));

/** The `messages` of the first request to `path`; throws if none was sent. */
function sentMessages(path: string): Record<string, unknown>[] {
  const call = calls().find((entry) => entry.url.endsWith(path));
  if (!call) {
    throw new Error(`No request to ${path}`);
  }
  return (call.body as { messages: Record<string, unknown>[] }).messages;
}

const json = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
    status,
  });

const sentOk = (...ids: string[]) =>
  json(
    { sentMessages: ids.map((id) => ({ id, quoteToken: `q-${id}` })) },
    200,
    {
      "x-line-request-id": `req-${ids.join("-")}`,
    }
  );

/** Route fetches by path so unrelated lookups (profiles) never break a test. */
function routeFetch(
  routes: Record<
    string,
    (url: string, init?: RequestInit) => Response | Promise<Response>
  >
) {
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    for (const [fragment, handler] of Object.entries(routes)) {
      if (String(url).includes(fragment)) {
        return Promise.resolve(handler(String(url), init));
      }
    }
    if (String(url).includes("/v2/bot/profile/")) {
      return Promise.resolve(
        json({
          displayName: "Somchai",
          pictureUrl: "https://profile.line-scdn.net/p",
          userId: USER,
        })
      );
    }
    return Promise.resolve(sentOk("default"));
  });
}

interface Harness {
  adapter: LineAdapter;
  chat: ChatInstance;
  state: MockStateAdapter;
}

async function harness(
  config: Partial<ConstructorParameters<typeof LineAdapter>[0]> = {}
): Promise<Harness> {
  const state = createMockState();
  const chat = createMockChatInstance({ state });
  const adapter = new LineAdapter({
    botUserId: BOT,
    channelAccessToken: TOKEN,
    channelSecret: SECRET,
    logger: createMockLogger(),
    ...config,
  });
  await adapter.initialize(chat);
  return { adapter, chat, state };
}

/** Build a signed webhook Request the way LINE would. */
function webhookRequest(payload: unknown, secret = SECRET): Request {
  const body = JSON.stringify(payload);
  return new Request("https://example.com/api/webhooks/line", {
    body,
    headers: {
      "content-type": "application/json",
      "x-line-signature": computeSignature(secret, body),
    },
    method: "POST",
  });
}

let eventCounter = 0;
const nextEventId = () =>
  `01JABCDEFGHJKMNPQRSTV${String(++eventCounter).padStart(5, "0")}`;

/** A text message event from a 1:1 chat. */
const textEvent = (overrides: Record<string, unknown> = {}) => ({
  deliveryContext: { isRedelivery: false },
  message: {
    id: "500000000000001",
    markAsReadToken: "read-token-1",
    quoteToken: "quote-1",
    text: "hello bot",
    type: "text",
  },
  mode: "active",
  replyToken: "reply-token-1",
  source: { type: "user", userId: USER },
  // Current time: LINE retires reply tokens of events older than 20 minutes.
  timestamp: Date.now(),
  type: "message",
  webhookEventId: nextEventId(),
  ...overrides,
});

const payload = (...events: unknown[]) => ({ destination: BOT, events });

/** Resolve whatever processMessage received (a factory or a Message). */
async function dispatchedMessages(
  chat: ChatInstance
): Promise<Message<LineRawMessage>[]> {
  const mock = chat.processMessage as unknown as ReturnType<typeof vi.fn>;
  const out: Message<LineRawMessage>[] = [];
  for (const [, , messageOrFactory] of mock.mock.calls) {
    out.push(
      typeof messageOrFactory === "function"
        ? await messageOrFactory()
        : messageOrFactory
    );
  }
  return out;
}

beforeEach(() => {
  eventCounter = 0;
  fetchMock = vi.fn();
  routeFetch({});
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("createLineAdapter", () => {
  it("throws when credentials are missing", () => {
    vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", "");
    vi.stubEnv("LINE_CHANNEL_SECRET", "");
    expect(() => createLineAdapter()).toThrow(MISSING_CONFIG_PATTERN);
    vi.unstubAllEnvs();
  });

  it("reads credentials from the environment", () => {
    vi.stubEnv("LINE_CHANNEL_ACCESS_TOKEN", TOKEN);
    vi.stubEnv("LINE_CHANNEL_SECRET", SECRET);
    expect(createLineAdapter()).toBeInstanceOf(LineAdapter);
    vi.unstubAllEnvs();
  });

  it("refuses a blank channel secret, which anyone could sign with", () => {
    expect(() =>
      createLineAdapter({ channelAccessToken: TOKEN, channelSecret: "   " })
    ).toThrow(CHANNEL_SECRET_PATTERN);
  });

  it("accepts a token provider instead of a static token", async () => {
    const getChannelAccessToken = vi.fn().mockResolvedValue("rotated-token");
    const { adapter } = await harness({
      channelAccessToken: undefined,
      getChannelAccessToken,
    });
    routeFetch({ "/v2/bot/message/push": () => sentOk("m1") });

    await adapter.postMessage(DM, "hi");

    expect(calls().at(-1)?.headers.get("authorization")).toBe(
      "Bearer rotated-token"
    );
  });
});

describe("initialize", () => {
  it("learns the bot user ID from bot info when not configured", async () => {
    routeFetch({
      "/v2/bot/info": () =>
        json({
          basicId: "@x",
          chatMode: "bot",
          displayName: "Bot",
          markAsReadMode: "manual",
          userId: "Ufrominfo000000000000000000000000",
        }),
    });
    const { adapter } = await harness({ botUserId: undefined });
    expect(adapter.botUserId).toBe("Ufrominfo000000000000000000000000");
  });

  it("never throws when bot info fails, and learns the ID from the next webhook", async () => {
    routeFetch({ "/v2/bot/info": () => json({ message: "boom" }, 500) });
    const { adapter } = await harness({ botUserId: undefined });
    expect(adapter.botUserId).toBeUndefined();

    await adapter.handleWebhook(webhookRequest(payload(textEvent())));
    expect(adapter.botUserId).toBe(BOT);
  });
});

describe("handleWebhook", () => {
  it("rejects a request whose signature does not match", async () => {
    const { adapter, chat } = await harness();
    const response = await adapter.handleWebhook(
      webhookRequest(payload(textEvent()), "wrong-secret")
    );
    expect(response.status).toBe(401);
    expect(chat).not.toHaveDispatched("processMessage");
  });

  it("rejects non-POST requests — LINE only ever POSTs", async () => {
    const { adapter } = await harness();
    const response = await adapter.handleWebhook(
      new Request("https://example.com/api/webhooks/line", { method: "GET" })
    );
    expect(response.status).toBe(405);
  });

  it("answers malformed JSON with 400", async () => {
    const { adapter } = await harness();
    const body = "{not json";
    const response = await adapter.handleWebhook(
      new Request("https://example.com", {
        body,
        headers: { "x-line-signature": computeSignature(SECRET, body) },
        method: "POST",
      })
    );
    expect(response.status).toBe(400);
  });

  it("dispatches a text message with the author's LINE display name", async () => {
    const { adapter, chat } = await harness();
    const response = await adapter.handleWebhook(
      webhookRequest(payload(textEvent()))
    );

    expect(response.status).toBe(200);
    const [message] = await dispatchedMessages(chat);
    expect(message?.text).toBe("hello bot");
    expect(message?.threadId).toBe(DM);
    expect(message?.author).toMatchObject({
      fullName: "Somchai",
      userId: USER,
      userName: "Somchai",
    });
  });

  it("does not wait for profile lookups before acknowledging the webhook", async () => {
    const { adapter, chat } = await harness();
    await adapter.handleWebhook(webhookRequest(payload(textEvent())));
    // The profile request happens only when Chat SDK resolves the factory.
    expect(calls().some((call) => call.url.includes("/v2/bot/profile/"))).toBe(
      false
    );
    await dispatchedMessages(chat);
    expect(calls().some((call) => call.url.includes("/v2/bot/profile/"))).toBe(
      true
    );
  });

  it("skips profile lookups when resolveProfiles is false", async () => {
    const { adapter, chat } = await harness({ resolveProfiles: false });
    await adapter.handleWebhook(webhookRequest(payload(textEvent())));
    const [message] = await dispatchedMessages(chat);
    expect(message?.author.fullName).toBe(USER);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes WebhookOptions through so waitUntil applies", async () => {
    const { adapter, chat } = await harness();
    const waitUntil = vi.fn();
    await adapter.handleWebhook(webhookRequest(payload(textEvent())), {
      waitUntil,
    });
    const mock = chat.processMessage as unknown as ReturnType<typeof vi.fn>;
    expect(mock.mock.calls[0]?.[3]).toMatchObject({ waitUntil });
  });

  it("returns 200 even when one event fails, so LINE does not redeliver the batch", async () => {
    const { adapter, chat, state } = await harness();
    vi.mocked(state.set).mockRejectedValueOnce(new Error("state down"));
    const response = await adapter.handleWebhook(
      webhookRequest(
        payload(
          textEvent(),
          textEvent({ message: { id: "2", text: "second", type: "text" } })
        )
      )
    );
    expect(response.status).toBe(200);
    expect(chat).toHaveDispatched("processMessage");
  });

  it("drops a redelivered event it already processed, but processes a first-time redelivery", async () => {
    const { adapter, chat } = await harness();
    const event = textEvent();
    await adapter.handleWebhook(webhookRequest(payload(event)));
    await adapter.handleWebhook(
      webhookRequest(
        payload({ ...event, deliveryContext: { isRedelivery: true } })
      )
    );
    expect(
      (chat.processMessage as unknown as ReturnType<typeof vi.fn>).mock.calls
    ).toHaveLength(1);

    const fresh = textEvent({ deliveryContext: { isRedelivery: true } });
    await adapter.handleWebhook(webhookRequest(payload(fresh)));
    expect(
      (chat.processMessage as unknown as ReturnType<typeof vi.fn>).mock.calls
    ).toHaveLength(2);
  });

  it("never dispatches a postback twice when LINE redelivers it", async () => {
    const { adapter, chat } = await harness();
    const postback = {
      deliveryContext: { isRedelivery: false },
      mode: "active",
      postback: { data: 'chat:{"a":"buy","v":"sku-1"}' },
      replyToken: "rt-postback",
      source: { type: "user", userId: USER },
      timestamp: 1_760_000_000_000,
      type: "postback",
      webhookEventId: nextEventId(),
    };
    await adapter.handleWebhook(webhookRequest(payload(postback)));
    await adapter.handleWebhook(
      webhookRequest(
        payload({ ...postback, deliveryContext: { isRedelivery: true } })
      )
    );
    expect(
      (chat.processAction as unknown as ReturnType<typeof vi.fn>).mock.calls
    ).toHaveLength(1);
  });

  it("does not dispatch standby-mode events to Chat SDK but still shows them to LINE handlers", async () => {
    const { adapter, chat } = await harness();
    const seen = vi.fn();
    adapter.onLineEvent("message", seen);
    await adapter.handleWebhook(
      webhookRequest(
        payload(textEvent({ mode: "standby", replyToken: undefined }))
      )
    );
    expect(chat).not.toHaveDispatched("processMessage");
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("ignores the webhook-verify probe's dummy reply token", async () => {
    const { adapter, state } = await harness();
    await adapter.handleWebhook(
      webhookRequest(
        payload(textEvent({ replyToken: "00000000000000000000000000000000" }))
      )
    );
    expect(
      [...state.cache.keys()].some((key) => key.startsWith("line:reply-token:"))
    ).toBe(false);
  });

  it("detects a structured mention of the bot and @all", async () => {
    const { adapter, chat } = await harness();
    await adapter.handleWebhook(
      webhookRequest(
        payload(
          textEvent({
            message: {
              id: "m1",
              mention: {
                mentionees: [
                  {
                    index: 0,
                    isSelf: true,
                    length: 4,
                    type: "user",
                    userId: BOT,
                  },
                ],
              },
              text: "@bot hi",
              type: "text",
            },
            source: { groupId: GROUP, type: "group", userId: USER },
          }),
          textEvent({
            message: {
              id: "m2",
              mention: { mentionees: [{ index: 0, length: 4, type: "all" }] },
              text: "@All hi",
              type: "text",
            },
            source: { groupId: GROUP, type: "group", userId: USER },
          }),
          textEvent({ message: { id: "m3", text: "plain", type: "text" } })
        )
      )
    );
    const messages = await dispatchedMessages(chat);
    // @All only counts with respondToAllMentions, so announcements stay quiet.
    expect(messages.map((message) => message.isMention)).toEqual([
      true,
      false,
      false,
    ]);
  });

  it("treats @All as a mention when respondToAllMentions is on", async () => {
    const { adapter, chat } = await harness({ respondToAllMentions: true });
    await adapter.handleWebhook(
      webhookRequest(
        payload(
          textEvent({
            message: {
              id: "m2",
              mention: { mentionees: [{ index: 0, length: 4, type: "all" }] },
              text: "@All hi",
              type: "text",
            },
            source: { groupId: GROUP, type: "group", userId: USER },
          })
        )
      )
    );
    const [message] = await dispatchedMessages(chat);
    expect(message?.isMention).toBe(true);
  });

  it("still dispatches a message type newer than the adapter", async () => {
    const { adapter, chat } = await harness({ resolveProfiles: false });
    await adapter.handleWebhook(
      webhookRequest(
        payload(textEvent({ message: { id: "m9", type: "hologram" } }))
      )
    );
    const [message] = await dispatchedMessages(chat);
    expect(message?.text).toBe("[hologram]");
  });

  it("calls any Messaging API endpoint through callApi", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/v2/bot/richmenu": () => json({ richMenuId: "richmenu-9" }),
    });

    await expect(
      adapter.callApi<{ richMenuId: string }>("/v2/bot/richmenu", {
        body: { name: "menu" },
      })
    ).resolves.toEqual({ richMenuId: "richmenu-9" });
    expect(calls().at(-1)).toMatchObject({
      body: { name: "menu" },
      method: "POST",
    });
    expect(calls().at(-1)?.headers.get("authorization")).toBe(
      `Bearer ${TOKEN}`
    );
  });

  it("exposes inbound media as a rehydratable lazy attachment", async () => {
    const { adapter, chat } = await harness();
    await adapter.handleWebhook(
      webhookRequest(
        payload(
          textEvent({
            message: {
              contentProvider: { type: "line" },
              id: "700000000000001",
              type: "image",
            },
          })
        )
      )
    );
    const [message] = await dispatchedMessages(chat);
    const attachment = message?.attachments[0];
    expect(attachment?.type).toBe("image");
    expect(attachment?.fetchMetadata).toMatchObject({
      lineMessageId: "700000000000001",
    });

    const revived = adapter.rehydrateAttachment(
      JSON.parse(JSON.stringify(attachment))
    );
    expect(typeof revived.fetchData).toBe("function");
  });
});

describe("lifecycle events map to Chat SDK hooks", () => {
  const base = {
    deliveryContext: { isRedelivery: false },
    mode: "active",
    timestamp: 1_760_000_000_000,
  };

  it("follow → processInstalled, unfollow → processUninstalled", async () => {
    const { adapter, chat } = await harness();
    await adapter.handleWebhook(
      webhookRequest(
        payload(
          {
            ...base,
            follow: { isUnblocked: false },
            replyToken: "rt-follow",
            source: { type: "user", userId: USER },
            type: "follow",
            webhookEventId: nextEventId(),
          },
          {
            ...base,
            source: { type: "user", userId: USER },
            type: "unfollow",
            webhookEventId: nextEventId(),
          }
        )
      )
    );
    expect(chat).toHaveDispatched("processInstalled");
    expect(chat).toHaveDispatched("processUninstalled");
  });

  it("memberJoined → one processMemberJoinedChannel per member", async () => {
    const { adapter, chat } = await harness();
    await adapter.handleWebhook(
      webhookRequest(
        payload({
          ...base,
          joined: {
            members: [
              { type: "user", userId: "U1" },
              { type: "user", userId: "U2" },
            ],
          },
          replyToken: "rt-joined",
          source: { groupId: GROUP, type: "group" },
          type: "memberJoined",
          webhookEventId: nextEventId(),
        })
      )
    );
    const mock = chat.processMemberJoinedChannel as unknown as ReturnType<
      typeof vi.fn
    >;
    expect(mock.mock.calls.map(([event]) => event.userId)).toEqual([
      "U1",
      "U2",
    ]);
    expect(mock.mock.calls[0]?.[0].channelId).toBe(GROUP_THREAD);
  });

  it("unsend → processMessageDeleted", async () => {
    const { adapter, chat } = await harness();
    await adapter.handleWebhook(
      webhookRequest(
        payload({
          ...base,
          source: { type: "user", userId: USER },
          type: "unsend",
          unsend: { messageId: "500000000000001" },
          webhookEventId: nextEventId(),
        })
      )
    );
    const mock = chat.processMessageDeleted as unknown as ReturnType<
      typeof vi.fn
    >;
    expect(mock.mock.calls[0]?.[0]).toMatchObject({
      messageId: "500000000000001",
      threadId: DM,
    });
  });

  it("messageEdited → processMessageUpdated, newest edit only", async () => {
    const { adapter, chat } = await harness();
    const edit = (timestamp: number, text: string) => ({
      ...base,
      message: { id: "800000000000001", text, type: "text" },
      source: { groupId: GROUP, type: "group", userId: USER },
      timestamp,
      type: "messageEdited",
      webhookEventId: nextEventId(),
    });
    await adapter.handleWebhook(
      webhookRequest(payload(edit(2000, "newest"), edit(1000, "older")))
    );
    const mock = chat.processMessageUpdated as unknown as ReturnType<
      typeof vi.fn
    >;
    expect(mock.mock.calls).toHaveLength(1);
    const message = await mock.mock.calls[0]?.[0].message();
    expect(message.text).toBe("newest");
    expect(message.metadata.edited).toBe(true);
  });

  it("skips hooks an older Chat SDK runtime lacks without failing the webhook", async () => {
    // eve 0.49 bundles Chat SDK 4.34, which has none of these hooks.
    const { adapter, chat } = await harness();
    const runtime = chat as Partial<ChatInstance>;
    runtime.processMessageDeleted = undefined;
    runtime.processMessageUpdated = undefined;
    runtime.processInstalled = undefined;
    runtime.processMemberJoinedChannel = undefined;
    const seen = vi.fn();
    adapter.onAnyLineEvent(seen);

    const response = await adapter.handleWebhook(
      webhookRequest(
        payload(
          {
            ...base,
            source: { type: "user", userId: USER },
            type: "unsend",
            unsend: { messageId: "500000000000001" },
            webhookEventId: nextEventId(),
          },
          {
            ...base,
            message: { id: "800000000000002", text: "edited", type: "text" },
            source: { groupId: GROUP, type: "group", userId: USER },
            type: "messageEdited",
            webhookEventId: nextEventId(),
          },
          {
            ...base,
            replyToken: "rt-follow-old-runtime",
            source: { type: "user", userId: USER },
            type: "follow",
            webhookEventId: nextEventId(),
          },
          {
            ...base,
            joined: { members: [{ type: "user", userId: "U1" }] },
            replyToken: "rt-joined-old-runtime",
            source: { groupId: GROUP, type: "group" },
            type: "memberJoined",
            webhookEventId: nextEventId(),
          }
        )
      )
    );

    expect(response.status).toBe(200);
    expect(seen.mock.calls.map(([event]) => event.type)).toEqual([
      "unsend",
      "messageEdited",
      "follow",
      "memberJoined",
    ]);
  });

  it("delivers LINE-only events to onLineEvent handlers", async () => {
    const { adapter } = await harness();
    const beacon = vi.fn();
    adapter.onLineEvent("beacon", beacon);
    await adapter.handleWebhook(
      webhookRequest(
        payload({
          ...base,
          beacon: { hwid: "d41d8cd98f", type: "enter" },
          replyToken: "rt-beacon",
          source: { type: "user", userId: USER },
          type: "beacon",
          webhookEventId: nextEventId(),
        })
      )
    );
    expect(beacon).toHaveBeenCalledWith(
      expect.objectContaining({
        beacon: { hwid: "d41d8cd98f", type: "enter" },
      }),
      expect.objectContaining({ threadId: DM })
    );
  });
});

describe("postMessage delivery path", () => {
  it("replies with the webhook's token instead of spending push quota", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/reply": () => sentOk("r1") });
    await adapter.handleWebhook(webhookRequest(payload(textEvent())));

    const raw = await adapter.postMessage(DM, "hi");

    const reply = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/reply")
    );
    expect(reply?.body).toMatchObject({
      messages: [{ text: "hi", type: "text" }],
      replyToken: "reply-token-1",
    });
    expect(raw.id).toBe("r1");
    expect(raw.raw.sentMessages?.[0]).toMatchObject({ id: "r1" });
  });

  it("pushes with a retry key when no reply token is available", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("p1") });

    await adapter.postMessage(DM, "hi");

    const push = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/push")
    );
    expect(push?.body).toMatchObject({
      messages: [{ text: "hi", type: "text" }],
      to: USER,
    });
    expect(push?.headers.get("x-line-retry-key")).toMatch(RETRY_KEY_PATTERN);
  });

  it("splits long text and batches at five messages per request", async () => {
    const { adapter } = await harness({ markdownRendering: "text" });
    routeFetch({ "/v2/bot/message/push": () => sentOk("p") });
    const text = Array.from({ length: 7 }, (_, i) =>
      `${i}`.repeat(LINE_TEXT_LIMIT - 10)
    ).join("\n\n");

    await adapter.postMessage(DM, text);

    const pushes = calls().filter((call) =>
      call.url.endsWith("/v2/bot/message/push")
    );
    expect(
      pushes.map(
        (call) => (call.body as { messages: unknown[] }).messages.length
      )
    ).toEqual([5, 2]);
  });

  it("rejects an empty post rather than calling the API", async () => {
    const { adapter } = await harness();
    await expect(adapter.postMessage(DM, "   ")).rejects.toThrow(EMPTY_PATTERN);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends native LINE messages posted as a PostableObject", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("s1") });
    const postable = linePostable(lineSticker("446", "1988"), {
      fallbackText: "thanks!",
    });

    await adapter.postObject(DM, postable.kind, postable.getPostData());

    const push = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/push")
    );
    expect(push?.body).toMatchObject({
      messages: [{ packageId: "446", stickerId: "1988", type: "sticker" }],
    });
  });

  it("accepts LINE-native object literals for migration from other LINE adapters", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("l1") });

    await adapter.postMessage(DM, {
      location: {
        address: "Bangkok",
        latitude: 13.75,
        longitude: 100.5,
        title: "Office",
      },
    } as never);

    const push = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/push")
    );
    expect(push?.body).toMatchObject({
      messages: [{ title: "Office", type: "location" }],
    });
  });

  it("renders a Markdown table as a Flex bubble in auto mode", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("f1") });

    await adapter.postMessage(DM, {
      markdown: "| Plan | Price |\n|---|---|\n| Pro | 990 |",
    });

    const [message] = sentMessages("/v2/bot/message/push");
    expect(message?.type).toBe("flex");
    expect(message?.altText).toContain("Pro");
  });

  it("keeps casual Markdown as plain text in auto mode", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("t1") });

    await adapter.postMessage(DM, { markdown: "Sure — **done**." });

    const push = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/push")
    );
    expect(push?.body).toMatchObject({
      messages: [{ text: "Sure — done.", type: "text" }],
    });
  });

  it("uploads binary files through uploadFile and sends them as image messages", async () => {
    const uploadFile = vi.fn().mockResolvedValue({
      previewUrl: "https://cdn.example.com/p.jpg",
      url: "https://cdn.example.com/a.jpg",
    });
    const { adapter } = await harness({ uploadFile });
    routeFetch({ "/v2/bot/message/push": () => sentOk("t", "i") });

    await adapter.postMessage(DM, {
      files: [
        {
          data: Buffer.from("jpeg"),
          filename: "a.jpg",
          mimeType: "image/jpeg",
        },
      ],
      markdown: "Here you go",
    });

    expect(uploadFile).toHaveBeenCalledTimes(1);
    const push = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/push")
    );
    expect(push?.body).toMatchObject({
      messages: [
        { text: "Here you go", type: "text" },
        {
          originalContentUrl: "https://cdn.example.com/a.jpg",
          previewImageUrl: "https://cdn.example.com/p.jpg",
          type: "image",
        },
      ],
    });
  });

  it("moves quick replies onto the last message, the only place LINE shows them", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("c", "i") });

    await adapter.postMessage(DM, {
      attachments: [{ type: "image", url: "https://cdn.example.com/a.jpg" }],
      card: {
        children: [
          {
            children: [1, 2, 3, 4, 5].map((n) => ({
              id: `b${n}`,
              label: `Button ${n}`,
              type: "button" as const,
            })),
            type: "actions",
          },
        ],
        title: "Pick",
        type: "card",
      },
    } as never);

    const messages = sentMessages("/v2/bot/message/push");
    expect(messages.map((message) => message.type)).toEqual(["flex", "image"]);
    expect(messages[0]?.quickReply).toBeUndefined();
    expect(messages[1]?.quickReply).toBeDefined();
  });
});

describe("reply (quote reply)", () => {
  it("quotes the target message using the token from its webhook", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/reply": () => sentOk("r1") });
    await adapter.handleWebhook(webhookRequest(payload(textEvent())));

    await adapter.reply(DM, "500000000000001", "answering that");

    const reply = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/reply")
    );
    expect(reply?.body).toMatchObject({
      messages: [{ quoteToken: "quote-1", text: "answering that" }],
    });
  });

  it("posts without a quote when the token is unknown", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("p1") });

    await adapter.reply(DM, "unknown-message", "hi");

    const [message] = sentMessages("/v2/bot/message/push");
    expect(message?.quoteToken).toBeUndefined();
  });
});

describe("markAsRead", () => {
  it("uses the markAsReadToken from the message's webhook", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/v2/bot/chat/markAsRead": () => new Response(null, { status: 200 }),
    });
    await adapter.handleWebhook(webhookRequest(payload(textEvent())));

    await adapter.markAsRead(DM, "500000000000001");

    const call = calls().find((entry) =>
      entry.url.endsWith("/v2/bot/chat/markAsRead")
    );
    expect(call?.body).toEqual({ markAsReadToken: "read-token-1" });
  });

  it("throws a ValidationError when no token is known", async () => {
    const { adapter } = await harness();
    await expect(adapter.markAsRead(DM, "nope")).rejects.toThrow(
      MARK_AS_READ_TOKEN_PATTERN
    );
  });
});

describe("startTyping", () => {
  it("shows the loading indicator in a 1:1 chat and keeps it alive until a message is sent", async () => {
    vi.useFakeTimers();
    const { adapter } = await harness({ loadingSeconds: 10 });
    routeFetch({
      "/v2/bot/chat/loading/start": () => json({}, 202),
      "/v2/bot/message/push": () => sentOk("p"),
    });

    await adapter.startTyping(DM);
    await vi.advanceTimersByTimeAsync(25_000);
    const loading = () =>
      calls().filter((call) => call.url.endsWith("/v2/bot/chat/loading/start"));
    expect(loading().length).toBeGreaterThanOrEqual(3);
    expect(loading()[0]?.body).toEqual({ chatId: USER, loadingSeconds: 10 });

    await adapter.postMessage(DM, "done");
    const count = loading().length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(loading().length).toBe(count);
  });

  it("is a no-op in groups, where LINE has no indicator", async () => {
    const { adapter } = await harness();
    await adapter.startTyping(GROUP_THREAD);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never lets an indicator failure surface to the caller", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/v2/bot/chat/loading/start": () => json({ message: "nope" }, 400),
    });
    await expect(adapter.startTyping(DM)).resolves.toBeUndefined();
    await adapter.endTyping(DM);
  });
});

describe("stream", () => {
  it("collects the stream and sends it once, reply-first", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/v2/bot/chat/loading/start": () => json({}, 202),
      "/v2/bot/message/reply": () => sentOk("r1"),
    });
    await adapter.handleWebhook(webhookRequest(payload(textEvent())));

    async function* chunks() {
      yield "Hello ";
      yield { text: "**world**", type: "markdown_text" as const };
    }
    const raw = await adapter.stream(DM, chunks());

    const reply = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/reply")
    );
    expect(reply?.body).toMatchObject({
      messages: [{ text: "Hello world", type: "text" }],
    });
    expect(raw.id).toBe("r1");
  });

  it("sends nothing for an empty stream", async () => {
    const { adapter } = await harness();
    async function* empty() {}
    const raw = await adapter.stream(GROUP_THREAD, empty());
    expect(raw.id).toBe("");
    expect(calls().some((call) => call.url.includes("/message/"))).toBe(false);
  });
});

describe("users and channels", () => {
  it("getUser maps a LINE profile", async () => {
    const { adapter } = await harness();
    await expect(adapter.getUser(USER)).resolves.toMatchObject({
      avatarUrl: "https://profile.line-scdn.net/p",
      fullName: "Somchai",
      isBot: false,
      userId: USER,
    });
  });

  it("openDM builds the 1:1 thread ID without an API call", async () => {
    const { adapter } = await harness();
    await expect(adapter.openDM(USER)).resolves.toBe(DM);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetchChannelInfo reports a group's name and size", async () => {
    const { adapter } = await harness();
    routeFetch({
      [`/v2/bot/group/${GROUP}/summary`]: () =>
        json({
          groupId: GROUP,
          groupName: "Sales team",
          pictureUrl: "https://g",
        }),
      [`/v2/bot/group/${GROUP}/members/count`]: () => json({ count: 12 }),
    });
    await expect(adapter.fetchChannelInfo(GROUP_THREAD)).resolves.toMatchObject(
      {
        channelVisibility: "private",
        isDM: false,
        memberCount: 12,
        name: "Sales team",
      }
    );
  });
});

describe("unsupported operations", () => {
  it("throws NotImplementedError so Chat SDK degrades instead of erroring", async () => {
    const { adapter } = await harness();
    await expect(adapter.editMessage()).rejects.toBeInstanceOf(
      NotImplementedError
    );
    await expect(adapter.deleteMessage()).rejects.toBeInstanceOf(
      NotImplementedError
    );
    await expect(adapter.addReaction(DM, "m", "👍")).rejects.toBeInstanceOf(
      NotImplementedError
    );
    await expect(adapter.removeReaction(DM, "m", "👍")).rejects.toBeInstanceOf(
      NotImplementedError
    );
  });
});

describe("native message rules at the adapter", () => {
  it("moves a native message's quick reply onto the last message", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("a", "b") });

    await adapter.sendLineMessages(DM, [
      {
        quickReply: {
          items: [
            {
              action: { label: "Yes", text: "yes", type: "message" },
              type: "action",
            },
          ],
        },
        text: "first",
        type: "text",
      },
      lineSticker("446", "1988"),
    ]);

    const [first, second] = sentMessages("/v2/bot/message/push");
    expect(first?.quickReply).toBeUndefined();
    expect(second?.quickReply).toBeDefined();
  });

  it("carries a quoteToken from a Markdown postable onto the rendered text", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("q") });

    await adapter.postMessage(DM, {
      markdown: "ok",
      quoteToken: "quote-77",
    } as never);

    const push = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/push")
    );
    expect(push?.body).toMatchObject({
      messages: [{ quoteToken: "quote-77", text: "ok" }],
    });
  });

  it("refuses mentions in a 1:1 chat, where LINE cannot render them", async () => {
    const { adapter } = await harness();
    await expect(
      adapter.sendLineMessages(DM, {
        substitution: {
          m: { mentionee: { type: "user", userId: USER }, type: "mention" },
        },
        text: "{m} hi",
        type: "textV2",
      })
    ).rejects.toThrow(MENTIONS_PATTERN);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("drops a video trackingId in a group, where LINE refuses it", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("v") });

    await adapter.sendLineMessages(GROUP_THREAD, {
      originalContentUrl: "https://cdn.example.com/v.mp4",
      previewImageUrl: "https://cdn.example.com/v.jpg",
      trackingId: "track-1",
      type: "video",
    });

    const [video] = sentMessages("/v2/bot/message/push");
    expect(video).not.toHaveProperty("trackingId");
    expect(video?.originalContentUrl).toBe("https://cdn.example.com/v.mp4");
  });

  it("rejects postObject kinds LINE cannot render", async () => {
    const { adapter } = await harness();
    await expect(adapter.postObject(DM, "plan", {})).rejects.toBeInstanceOf(
      NotImplementedError
    );
  });
});

describe("Markdown cost guard", () => {
  it("prefers plain text when Flex would need more requests than text", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("x") });
    // Two headings make auto mode pick Flex, but thousands of short list
    // items cost far more Flex JSON than characters of plain text.
    const items = Array.from({ length: 3000 }, (_, i) => `- item ${i}`).join(
      "\n"
    );

    await adapter.postMessage(DM, {
      markdown: `## Inventory\n\n## Items\n\n${items}`,
    });

    const pushes = calls().filter((call) =>
      call.url.endsWith("/v2/bot/message/push")
    );
    const sent = pushes.flatMap(
      (call) => (call.body as { messages: Array<{ type: string }> }).messages
    );
    expect(sent.every((message) => message.type === "text")).toBe(true);
  });
});

describe("postbacks with picker params", () => {
  it("passes the picked date through as the action value", async () => {
    const { adapter, chat } = await harness();
    await adapter.handleWebhook(
      webhookRequest(
        payload({
          deliveryContext: { isRedelivery: false },
          mode: "active",
          postback: {
            data: 'chat:{"a":"pick-date"}',
            params: { date: "2026-10-09" },
          },
          replyToken: "rt-date",
          source: { type: "user", userId: USER },
          timestamp: 1_760_000_000_000,
          type: "postback",
          webhookEventId: nextEventId(),
        })
      )
    );
    const event = (chat.processAction as unknown as ReturnType<typeof vi.fn>)
      .mock.calls[0]?.[0];
    expect(event).toMatchObject({ actionId: "pick-date", value: "2026-10-09" });
  });

  it("still dispatches an expired parked payload, with a warning", async () => {
    const logger = createMockLogger();
    const { adapter, chat } = await harness({ logger });
    await adapter.handleWebhook(
      webhookRequest(
        payload({
          deliveryContext: { isRedelivery: false },
          mode: "active",
          postback: { data: "chat-ref:gone0000000000000000000" },
          replyToken: "rt-expired",
          source: { type: "user", userId: USER },
          timestamp: 1_760_000_000_000,
          type: "postback",
          webhookEventId: nextEventId(),
        })
      )
    );
    expect(chat).toHaveDispatched("processAction");
    expect(logger.warn).toHaveBeenCalledWith(
      "LINE postback payload expired",
      expect.anything()
    );
  });
});

describe("LINE event hooks", () => {
  it("onAnyLineEvent sees every event, and the returned function unsubscribes", async () => {
    const { adapter } = await harness();
    const seen = vi.fn();
    const stop = adapter.onAnyLineEvent(seen);

    await adapter.handleWebhook(webhookRequest(payload(textEvent())));
    stop();
    await adapter.handleWebhook(webhookRequest(payload(textEvent())));

    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("follow clears a cached missing profile so the new friend gets a name", async () => {
    const { adapter, chat, state } = await harness();
    let profileStatus = 404;
    routeFetch({
      "/v2/bot/profile/": () =>
        profileStatus === 404
          ? json({ message: "Not found" }, 404)
          : json({ displayName: "Somchai", userId: USER }),
    });
    await adapter.getUser(USER);
    expect(
      [...state.cache.keys()].some((key) => key.startsWith("line:profile:"))
    ).toBe(true);

    profileStatus = 200;
    await adapter.handleWebhook(
      webhookRequest(
        payload({
          deliveryContext: { isRedelivery: false },
          follow: { isUnblocked: true },
          mode: "active",
          replyToken: "rt-follow-2",
          source: { type: "user", userId: USER },
          timestamp: 1_760_000_000_000,
          type: "follow",
          webhookEventId: nextEventId(),
        })
      )
    );
    expect(chat).toHaveDispatched("processInstalled");
    await expect(adapter.getUser(USER)).resolves.toMatchObject({
      fullName: "Somchai",
    });
  });
});

describe("bulk sends", () => {
  it("broadcasts a postable with a retry key", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/v2/bot/message/broadcast": () =>
        json({}, 200, { "x-line-request-id": "req-b" }),
    });

    const result = await adapter.broadcast("Sale starts now");

    const call = calls().find((entry) =>
      entry.url.endsWith("/v2/bot/message/broadcast")
    );
    expect(call?.body).toMatchObject({
      messages: [{ text: "Sale starts now", type: "text" }],
    });
    expect(call?.headers.get("x-line-retry-key")).toMatch(RETRY_KEY_PATTERN);
    expect(result.requestId).toBe("req-b");
  });

  it("splits a multicast past 500 recipients", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/multicast": () => json({}) });
    const users = Array.from(
      { length: 1200 },
      (_, i) => `U${i.toString(16).padStart(32, "0")}`
    );

    const result = await adapter.multicast(users, [lineSticker("446", "1988")]);

    const multicasts = calls().filter((entry) =>
      entry.url.endsWith("/v2/bot/message/multicast")
    );
    expect(
      multicasts.map((entry) => (entry.body as { to: string[] }).to.length)
    ).toEqual([500, 500, 200]);
    expect(result.recipientCount).toBe(1200);
  });

  it("refuses mentions in a broadcast", async () => {
    const { adapter } = await harness();
    await expect(
      adapter.broadcast([
        {
          substitution: { m: { mentionee: { type: "all" }, type: "mention" } },
          text: "{m}",
          type: "textV2",
        },
      ])
    ).rejects.toThrow(MENTIONS_PATTERN);
  });

  it("narrowcasts and reads progress by request ID", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/v2/bot/message/narrowcast": () =>
        json({}, 202, { "x-line-request-id": "req-n" }),
      "/v2/bot/message/progress/narrowcast": () =>
        json({ phase: "succeeded", successCount: 10 }),
    });

    const request = await adapter.narrowcast("Hi", {
      filter: { demographic: { oneOf: ["th_01"], type: "area" } },
    });
    const progress = await adapter.getNarrowcastProgress(
      request.requestId ?? ""
    );

    expect(request.requestId).toBe("req-n");
    expect(progress).toMatchObject({ phase: "succeeded", successCount: 10 });
    expect(calls().at(-1)?.url).toContain("requestId=req-n");
  });
});

describe("platform helpers", () => {
  it("links, reads, and unlinks a user's rich menu", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/richmenu/richmenu-1": () => json({}),
      [`/v2/bot/user/${USER}/richmenu`]: (_url, init) =>
        init?.method === "DELETE"
          ? json({})
          : json({ message: "Not found" }, 404),
    });

    await adapter.linkRichMenu(USER, "richmenu-1");
    await expect(adapter.getUserRichMenuId(USER)).resolves.toBeNull();
    await adapter.unlinkRichMenu(USER);

    const link = calls().find((entry) =>
      entry.url.endsWith(`/v2/bot/user/${USER}/richmenu/richmenu-1`)
    );
    expect(link?.method).toBe("POST");
    expect(calls().some((entry) => entry.method === "DELETE")).toBe(true);
  });

  it("reports the message quota with what is left", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/v2/bot/message/quota/consumption": () => json({ totalUsage: 120 }),
      "/v2/bot/message/quota": () => json({ type: "limited", value: 500 }),
    });
    await expect(adapter.getMessageQuota()).resolves.toEqual({
      limit: 500,
      remaining: 380,
      type: "limited",
      used: 120,
    });
  });

  it("issues an account-link token", async () => {
    const { adapter } = await harness();
    routeFetch({
      [`/v2/bot/user/${USER}/linkToken`]: () =>
        json({ linkToken: "NMZTNuVrPTqlr2IF8Bnymkb7rXfYv5EY" }),
    });
    await expect(adapter.issueLinkToken(USER)).resolves.toBe(
      "NMZTNuVrPTqlr2IF8Bnymkb7rXfYv5EY"
    );
  });

  it("pages through follower IDs", async () => {
    const { adapter } = await harness();
    let page = 0;
    routeFetch({
      "/v2/bot/followers/ids": () => {
        page += 1;
        return page === 1
          ? json({ next: "cursor-2", userIds: ["U1", "U2"] })
          : json({ userIds: ["U3"] });
      },
    });
    const ids: string[] = [];
    for await (const id of adapter.followerIds()) {
      ids.push(id);
    }
    expect(ids).toEqual(["U1", "U2", "U3"]);
  });

  it("leaves a group but refuses to leave a 1:1 chat", async () => {
    const { adapter } = await harness();
    routeFetch({ [`/v2/bot/group/${GROUP}/leave`]: () => json({}) });

    await adapter.leaveChat(GROUP_THREAD);
    expect(calls().at(-1)).toMatchObject({ method: "POST" });
    await expect(adapter.leaveChat(DM)).rejects.toThrow(ONE_TO_ONE_PATTERN);
    expect(() => adapter.memberIds(DM)).toThrow(ONE_TO_ONE_PATTERN);
  });

  it("asks LINE to validate messages without sending them", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/validate/push": () => json({}) });
    await adapter.validateMessages("push", [lineSticker("446", "1988")]);
    expect(calls().at(-1)?.url).toContain("/v2/bot/message/validate/push");
  });

  it("downloads an inbound message's content and preview", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/content/preview": () => new Response(Buffer.from("preview")),
      "/content": () => new Response(Buffer.from("binary")),
    });
    await expect(adapter.downloadContent("123")).resolves.toEqual(
      Buffer.from("binary")
    );
    await expect(adapter.downloadPreview("123")).resolves.toEqual(
      Buffer.from("preview")
    );
  });

  it("describes threads and channels", async () => {
    const { adapter } = await harness();
    await expect(adapter.fetchThread(DM)).resolves.toMatchObject({
      channelName: "Somchai",
      channelVisibility: "private",
      isDM: true,
    });
    expect(adapter.getChannelVisibility(DM)).toBe("private");
    expect(adapter.channelIdFromThreadId(GROUP_THREAD)).toBe(GROUP_THREAD);
  });

  it("stops typing refreshers on disconnect", async () => {
    vi.useFakeTimers();
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/chat/loading/start": () => json({}, 202) });
    await adapter.startTyping(DM);
    await adapter.disconnect();
    const before = calls().length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls().length).toBe(before);
  });
});

describe("review fixes", () => {
  it("still dispatches a message when the reply token cannot be stored", async () => {
    const { adapter, chat, state } = await harness();
    vi.mocked(state.set).mockRejectedValue(new Error("redis timeout"));

    const response = await adapter.handleWebhook(
      webhookRequest(payload(textEvent()))
    );

    expect(response.status).toBe(200);
    expect(chat).toHaveDispatched("processMessage");
  });

  it("answers 503 when an event could not be handed off, so LINE redelivers it", async () => {
    const { adapter, chat, state } = await harness();
    vi.mocked(state.setIfNotExists).mockRejectedValueOnce(
      new Error("redis down")
    );
    const event = textEvent();

    const first = await adapter.handleWebhook(webhookRequest(payload(event)));
    expect(first.status).toBe(503);
    expect(chat).not.toHaveDispatched("processMessage");

    // The redelivery goes through once state is back.
    const second = await adapter.handleWebhook(
      webhookRequest(
        payload({ ...event, deliveryContext: { isRedelivery: true } })
      )
    );
    expect(second.status).toBe(200);
    expect(chat).toHaveDispatched("processMessage");
  });

  it("acknowledges a deterministic failure with 200 instead of asking for redelivery", async () => {
    const { adapter } = await harness();
    const response = await adapter.handleWebhook(
      webhookRequest(
        payload({
          deliveryContext: { isRedelivery: false },
          mode: "active",
          source: { type: "user", userId: USER },
          timestamp: 1_760_000_000_000,
          type: "unsend",
          unsend: {},
          webhookEventId: nextEventId(),
        })
      )
    );
    expect(response.status).toBe(200);
  });

  it("keeps the read token when the message is later edited", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/v2/bot/chat/markAsRead": () => new Response(null, { status: 200 }),
    });
    const original = textEvent({
      message: {
        id: "900000000000001",
        markAsReadToken: "read-1",
        quoteToken: "q-1",
        text: "v1",
        type: "text",
      },
      source: { groupId: GROUP, type: "group", userId: USER },
    });
    const edit = {
      ...original,
      message: {
        id: "900000000000001",
        quoteToken: "q-2",
        text: "v2",
        type: "text",
      },
      timestamp: Date.now() + 60_000,
      type: "messageEdited",
      webhookEventId: nextEventId(),
    };

    await adapter.handleWebhook(webhookRequest(payload(original, edit)));
    await adapter.markAsRead(GROUP_THREAD, "900000000000001");

    expect(
      calls().find((call) => call.url.endsWith("/v2/bot/chat/markAsRead"))?.body
    ).toEqual({
      markAsReadToken: "read-1",
    });
  });

  it("forgets an unsent message's tokens", async () => {
    const { adapter, state } = await harness();
    await adapter.handleWebhook(webhookRequest(payload(textEvent())));
    expect(state.cache.has("line:msg:500000000000001")).toBe(true);

    await adapter.handleWebhook(
      webhookRequest(
        payload({
          deliveryContext: { isRedelivery: false },
          mode: "active",
          source: { type: "user", userId: USER },
          timestamp: 1_760_000_100_000,
          type: "unsend",
          unsend: { messageId: "500000000000001" },
          webhookEventId: nextEventId(),
        })
      )
    );
    expect(state.cache.has("line:msg:500000000000001")).toBe(false);
  });

  it("never uses the group ID as the author of a group message without a user ID", async () => {
    const { adapter, chat } = await harness({ resolveProfiles: false });
    await adapter.handleWebhook(
      webhookRequest(
        payload(textEvent({ source: { groupId: GROUP, type: "group" } }))
      )
    );
    const [message] = await dispatchedMessages(chat);

    expect(message?.author.userId).not.toBe(GROUP);
    expect(message?.author.userId).toBe(`unknown-${GROUP}`);
    await expect(adapter.openDM(message?.author.userId ?? "")).rejects.toThrow(
      NOT_A_USER_ID_PATTERN
    );
  });

  it("refuses to push a 1:1 thread whose ID names a group", async () => {
    const { adapter } = await harness();
    await expect(
      adapter.postMessage(`line:${BOT}:user:${GROUP}`, "secret")
    ).rejects.toThrow(NO_LINE_USER_PATTERN);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("marks inbound authors as humans so participants can be listed", async () => {
    const { adapter, chat } = await harness({ resolveProfiles: false });
    await adapter.handleWebhook(webhookRequest(payload(textEvent())));
    const [message] = await dispatchedMessages(chat);
    expect(message?.author.isBot).toBe(false);
  });

  it("refuses threads that belong to another LINE channel", async () => {
    const { adapter } = await harness();
    const foreign = `line:U${"9".repeat(32)}:user:${USER}`;
    await expect(adapter.postMessage(foreign, "hi")).rejects.toThrow(
      OTHER_CHANNEL_PATTERN
    );
    await expect(adapter.markAsRead(foreign, "m")).rejects.toThrow(
      OTHER_CHANNEL_PATTERN
    );
    await expect(adapter.startTyping(foreign)).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("moves quick replies to the last message in bulk sends too", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/broadcast": () => json({}) });

    await adapter.broadcast([
      {
        quickReply: {
          items: [
            {
              action: { label: "Yes", text: "yes", type: "message" },
              type: "action",
            },
          ],
        },
        text: "first",
        type: "text",
      },
      lineSticker("446", "1988"),
    ]);

    const [first, second] = sentMessages("/v2/bot/message/broadcast");
    expect(first?.quickReply).toBeUndefined();
    expect(second?.quickReply).toBeDefined();
  });

  it("does not let an older event's reply token displace a fresher one", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/reply": () => sentOk("r") });
    const fresh = textEvent({
      replyToken: "fresh-token",
      timestamp: Date.now(),
    });
    const older = textEvent({
      message: { id: "500000000000009", text: "late", type: "text" },
      replyToken: "older-token",
      timestamp: Date.now() - 60_000,
    });

    await adapter.handleWebhook(webhookRequest(payload(fresh)));
    await adapter.handleWebhook(webhookRequest(payload(older)));
    await adapter.postMessage(DM, "answer");

    const reply = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/reply")
    );
    expect(reply?.body).toMatchObject({ replyToken: "fresh-token" });
  });
});

describe("typed inbound data", () => {
  it("dispatches LineMessage instances with LINE-native getters", async () => {
    const { adapter, chat } = await harness({ resolveProfiles: false });
    await adapter.handleWebhook(
      webhookRequest(
        payload(
          textEvent({
            message: {
              id: "910000000000001",
              mention: {
                mentionees: [
                  {
                    index: 0,
                    isSelf: true,
                    length: 4,
                    type: "user",
                    userId: BOT,
                  },
                ],
              },
              quoteToken: "quote-typed",
              text: "@bot hi",
              type: "text",
            },
            source: { groupId: GROUP, type: "group", userId: USER },
          })
        )
      )
    );
    const [message] = await dispatchedMessages(chat);

    expect(isLineMessage(message)).toBe(true);
    expect((message as LineMessage).mentionsBot).toBe(true);
    expect((message as LineMessage).quoteToken).toBe("quote-typed");
    // Survives Chat SDK serialization, where the subclass is lost.
    const revived = JSON.parse(JSON.stringify(message?.toJSON()));
    expect(getLineMessageData(revived)?.quoteToken).toBe("quote-typed");
  });

  it("names a sticker by its keywords when the sender typed no text", async () => {
    const { adapter, chat } = await harness({ resolveProfiles: false });
    const sticker = (message: Record<string, unknown>) =>
      textEvent({
        message: {
          id: `92000000000000${String(++eventCounter).padStart(2, "0")}`,
          packageId: "11537",
          stickerId: "52002750",
          stickerResourceType: "ANIMATION",
          type: "sticker",
          ...message,
        },
      });
    await adapter.handleWebhook(
      webhookRequest(
        payload(
          sticker({ keywords: ["Bye", "Goodbye", "See you", "Later"] }),
          sticker({ keywords: ["Bye"], text: "ไปก่อนนะ" }),
          sticker({ keywords: [] })
        )
      )
    );

    expect((await dispatchedMessages(chat)).map((m) => m.text)).toEqual([
      "[Sticker: Bye, Goodbye, See you]",
      "[Sticker: ไปก่อนนะ]",
      "[Sticker]",
    ]);
  });

  it("rethrows a rate limit from channel lookups so callers can back off", async () => {
    const { adapter } = await harness();
    routeFetch({
      [`/v2/bot/group/${GROUP}/summary`]: () =>
        json({ message: "Too many requests" }, 429, { "retry-after": "3" }),
      [`/v2/bot/group/${GROUP}/members/count`]: () => json({ count: 3 }),
    });
    await expect(adapter.fetchChannelInfo(GROUP_THREAD)).rejects.toMatchObject({
      retryAfter: 3,
    });
  });
});

describe("rendering without sending", () => {
  it("renders Markdown into the messages postMessage would send", async () => {
    const { adapter } = await harness();

    const short = await adapter.renderLineMessages({ markdown: "สวัสดีครับ" });
    const table = await adapter.renderLineMessages({
      markdown: "| บริการ | รายละเอียด |\n| --- | --- |\n| Sales | CRM |",
    });

    expect(short).toEqual([{ text: "สวัสดีครับ", type: "text" }]);
    expect(table.map((message) => message.type)).toEqual(["flex"]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("caller-keyed idempotent sends", () => {
  it("pushes under the caller's retry key and skips the reply token", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/message/push": () => sentOk("k") });
    await adapter.handleWebhook(webhookRequest(payload(textEvent())));
    const retryKey = "123e4567-e89b-42d3-a456-426614174000";

    await adapter.sendLineMessages(DM, lineSticker("446", "1988"), {
      retryKey,
    });

    expect(
      calls().some((call) => call.url.endsWith("/v2/bot/message/reply"))
    ).toBe(false);
    const push = calls().find((call) =>
      call.url.endsWith("/v2/bot/message/push")
    );
    expect(push?.headers.get("x-line-retry-key")).toBe(retryKey);
  });

  it("treats a repeated keyed send that LINE already accepted as delivered", async () => {
    const { adapter } = await harness();
    routeFetch({
      "/v2/bot/message/push": () =>
        json(
          {
            message: "The retry key is already accepted",
            sentMessages: [{ id: "first" }],
          },
          409,
          {
            "x-line-accepted-request-id": "req-first",
          }
        ),
    });
    const raw = await adapter.sendLineMessages(DM, lineSticker("446", "1988"), {
      retryKey: "123e4567-e89b-42d3-a456-426614174000",
    });
    expect(raw.id).toBe("first");
  });
});

describe("callApi binary bodies", () => {
  it("sends a raw binary body with its content type", async () => {
    const { adapter } = await harness();
    routeFetch({ "/v2/bot/richmenu/rm-1/content": () => json({}) });

    await adapter.callApi("/v2/bot/richmenu/rm-1/content", {
      blob: true,
      rawBody: {
        contentType: "image/png",
        data: new Uint8Array([137, 80, 78, 71]),
      },
    });

    const [, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
    expect(new Headers(init.headers).get("content-type")).toBe("image/png");
    expect(init.body).toBeInstanceOf(Uint8Array);
    expect(init.method).toBe("POST");
  });
});
