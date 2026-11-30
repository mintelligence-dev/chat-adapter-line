/**
 * End-to-end tests against a real `Chat` instance and the in-memory state
 * adapter — no mocked ChatInstance. A signed webhook goes in, Chat SDK routes
 * it to real handlers, and the handlers' posts come out as LINE API requests.
 */

import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, type Message, type Thread } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LineAdapter, linePostable, lineSticker } from "../index";
import { computeSignature } from "../signature";

const SECRET = "integration-secret";
const BOT = "U0000000000000000000000000000b07";
const USER = "U4af4980629a1b2c3d4e5f60718293a4b";
const GROUP = "Ca56f94637c4a1b2c3d4e5f60718293a4";

const REPLY_URL_PATTERN = /\/v2\/bot\/message\/reply$/;
const REPLY_TOKEN_PATTERN = /^reply-/;
const READ_TOKEN_PATTERN = /^read-/;
const QUOTE_TOKEN_PATTERN = /^quote-/;
/** The first postback `data` string in serialized Flex JSON. */
const POSTBACK_DATA_PATTERN = /"data":"((?:[^"\\]|\\.)*)"/;

interface Call {
  body: unknown;
  method: string;
  url: string;
}

let calls: Call[];
let eventCounter = 0;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}

beforeEach(() => {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      calls.push({
        body: init?.body ? JSON.parse(init.body as string) : undefined,
        method: init?.method ?? "GET",
        url: String(url),
      });
      if (String(url).includes("/v2/bot/profile/")) {
        return Promise.resolve(json({ displayName: "Somchai", userId: USER }));
      }
      if (String(url).includes("/v2/bot/group/")) {
        return Promise.resolve(json({ message: "Not found" }, 404));
      }
      return Promise.resolve(
        json({
          sentMessages: [{ id: `sent-${calls.length}`, quoteToken: "qt" }],
        })
      );
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A real Chat with the LINE adapter and in-memory state. */
function createBot() {
  const line = new LineAdapter({
    botUserId: BOT,
    channelAccessToken: "integration-token",
    channelSecret: SECRET,
    logger: {
      child: () => undefined as never,
      debug() {},
      error() {},
      info() {},
      warn() {},
    },
  });
  const bot = new Chat({
    adapters: { line },
    logger: "silent",
    state: createMemoryState(),
    userName: "integration-bot",
  });
  return { bot, line };
}

/** POST a signed webhook through Chat and wait for every handler to finish. */
async function deliver(
  bot: ReturnType<typeof createBot>["bot"],
  ...events: unknown[]
): Promise<Response> {
  const body = JSON.stringify({ destination: BOT, events });
  const tasks: Promise<unknown>[] = [];
  const response = await bot.webhooks.line(
    new Request("https://bot.example.com/api/webhooks/line", {
      body,
      headers: {
        "content-type": "application/json",
        "x-line-signature": computeSignature(SECRET, body),
      },
      method: "POST",
    }),
    { waitUntil: (task) => tasks.push(task) }
  );
  await Promise.all(tasks);
  return response;
}

function textEvent(text: string, overrides: Record<string, unknown> = {}) {
  eventCounter += 1;
  return {
    deliveryContext: { isRedelivery: false },
    message: {
      id: `70000000000${eventCounter}`,
      markAsReadToken: `read-${eventCounter}`,
      quoteToken: `quote-${eventCounter}`,
      text,
      type: "text",
    },
    mode: "active",
    replyToken: `reply-${eventCounter}`,
    source: { type: "user", userId: USER },
    timestamp: Date.now(),
    type: "message",
    webhookEventId: `01JINTEGRATION${String(eventCounter).padStart(12, "0")}`,
    ...overrides,
  };
}

const sends = () =>
  calls.filter((call) => call.url.includes("/v2/bot/message/"));

describe("real Chat end to end", () => {
  it("routes a DM to onDirectMessage and replies with the free reply token", async () => {
    const { bot } = createBot();
    const seen: Message[] = [];
    bot.onDirectMessage(async (thread: Thread, message: Message) => {
      seen.push(message);
      await thread.post(`Hi ${message.author.fullName}`);
    });

    const response = await deliver(bot, textEvent("hello"));

    expect(response.status).toBe(200);
    expect(seen[0]?.text).toBe("hello");
    expect(seen[0]?.author.fullName).toBe("Somchai");
    const [send] = sends();
    expect(send?.url).toMatch(REPLY_URL_PATTERN);
    expect(send?.body).toMatchObject({
      messages: [{ text: "Hi Somchai", type: "text" }],
      replyToken: expect.stringMatching(REPLY_TOKEN_PATTERN),
    });
  });

  it("posts native LINE messages through thread.post with linePostable", async () => {
    const { bot } = createBot();
    bot.onDirectMessage(async (thread: Thread) => {
      await thread.post(
        linePostable(lineSticker("446", "1988"), { fallbackText: "thanks!" })
      );
    });

    await deliver(bot, textEvent("sticker please"));

    expect(sends()[0]?.body).toMatchObject({
      messages: [{ packageId: "446", stickerId: "1988", type: "sticker" }],
    });
  });

  it("renders a card as Flex and routes the button tap back to onAction", async () => {
    const { bot } = createBot();
    const taps: Array<{ actionId: string; value?: string }> = [];
    bot.onDirectMessage(async (thread: Thread) => {
      await thread.post({
        card: {
          children: [
            {
              children: [
                { id: "buy", label: "Buy", type: "button", value: "sku-1" },
              ],
              type: "actions",
            },
          ],
          title: "Pro plan",
          type: "card",
        },
      });
    });
    bot.onAction("buy", async (event) => {
      taps.push({ actionId: event.actionId, value: event.value });
      await event.thread?.post("Added to cart");
    });

    await deliver(bot, textEvent("menu"));
    const flex = (
      sends()[0]?.body as { messages: Record<string, unknown>[] } | undefined
    )?.messages[0];
    expect(flex?.type).toBe("flex");
    const data = JSON.stringify(flex).match(POSTBACK_DATA_PATTERN)?.[1];
    expect(data).toBeDefined();

    eventCounter += 1;
    await deliver(bot, {
      deliveryContext: { isRedelivery: false },
      mode: "active",
      postback: { data: JSON.parse(`"${data}"`) },
      replyToken: "reply-postback",
      source: { type: "user", userId: USER },
      timestamp: Date.now(),
      type: "postback",
      webhookEventId: `01JINTEGRATIONPB${String(eventCounter).padStart(10, "0")}`,
    });

    expect(taps).toEqual([{ actionId: "buy", value: "sku-1" }]);
    expect(sends().at(-1)?.body).toMatchObject({
      messages: [{ text: "Added to cart" }],
      replyToken: "reply-postback",
    });
  });

  it("quote-replies and marks messages as read through the thread", async () => {
    const { bot } = createBot();
    bot.onDirectMessage(async (thread: Thread, message: Message) => {
      await thread.markAsRead();
      await thread.reply(message, "Got it");
    });

    await deliver(bot, textEvent("question"));

    const read = calls.find((call) =>
      call.url.endsWith("/v2/bot/chat/markAsRead")
    );
    expect(read?.body).toEqual({
      markAsReadToken: expect.stringMatching(READ_TOKEN_PATTERN),
    });
    expect(sends()[0]?.body).toMatchObject({
      messages: [
        {
          quoteToken: expect.stringMatching(QUOTE_TOKEN_PATTERN),
          text: "Got it",
        },
      ],
    });
  });

  it("ignores a duplicate delivery of the same event", async () => {
    const { bot } = createBot();
    const handler = vi.fn();
    bot.onDirectMessage(handler);
    const event = textEvent("once");

    await deliver(bot, event);
    await deliver(bot, { ...event, deliveryContext: { isRedelivery: true } });

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("reaches onMemberJoinedChannel and onInstalled for lifecycle events", async () => {
    const { bot } = createBot();
    const joined = vi.fn();
    const installed = vi.fn();
    bot.onMemberJoinedChannel(joined);
    bot.onInstalled(installed);

    eventCounter += 1;
    await deliver(
      bot,
      {
        deliveryContext: { isRedelivery: false },
        mode: "active",
        replyToken: "reply-join",
        source: { groupId: GROUP, type: "group" },
        timestamp: Date.now(),
        type: "join",
        webhookEventId: `01JINTEGRATIONJN${String(eventCounter).padStart(10, "0")}`,
      },
      {
        deliveryContext: { isRedelivery: false },
        joined: { members: [{ type: "user", userId: USER }] },
        mode: "active",
        replyToken: "reply-member",
        source: { groupId: GROUP, type: "group" },
        timestamp: Date.now(),
        type: "memberJoined",
        webhookEventId: `01JINTEGRATIONMJ${String(eventCounter).padStart(10, "0")}`,
      }
    );

    expect(installed).toHaveBeenCalledWith(
      expect.objectContaining({ action: "add", conversationId: GROUP })
    );
    expect(joined).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER })
    );
  });

  it("lists human participants, not the group, as thread participants", async () => {
    const { bot } = createBot();
    let participants: unknown[] = [];
    bot.onNewMention(async (thread: Thread) => {
      participants = await thread.getParticipants();
    });

    await deliver(
      bot,
      textEvent("@bot hi", {
        message: {
          id: "800000000000001",
          mention: {
            mentionees: [
              { index: 0, isSelf: true, length: 4, type: "user", userId: BOT },
            ],
          },
          text: "@bot hi",
          type: "text",
        },
        source: { groupId: GROUP, type: "group", userId: USER },
      })
    );

    expect(participants).toEqual([expect.objectContaining({ userId: USER })]);
  });
});
