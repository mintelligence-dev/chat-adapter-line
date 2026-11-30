import {
  createMockChatInstance,
  mockLogger,
  selfMessageContract,
  threadIdContract,
} from "@chat-adapter/tests";
import { afterEach, beforeEach, vi } from "vitest";
import { LineAdapter } from "../index";
import { computeSignature } from "../signature";
import type { LineThreadId } from "../types";

const SECRET = "contract-channel-secret";
const BOT = "Ubot0000000000000000000000000000";
const USER = "U4af4980629a1b2c3d4e5f60718293a4b";

const adapter = new LineAdapter({
  botUserId: BOT,
  channelAccessToken: "contract-token",
  channelSecret: SECRET,
  logger: mockLogger,
});

threadIdContract<LineThreadId>({
  name: "line",
  encode: (decoded) => adapter.encodeThreadId(decoded),
  decode: (id) => adapter.decodeThreadId(id),
  cases: [
    {
      decoded: { botUserId: BOT, sourceId: USER, sourceType: "user" },
      encoded: `line:${BOT}:user:${USER}`,
    },
    {
      decoded: {
        botUserId: BOT,
        sourceId: "Ca56f94637c4a1b2c3d4e5f60718293a4",
        sourceType: "group",
      },
      encoded: `line:${BOT}:group:Ca56f94637c4a1b2c3d4e5f60718293a4`,
    },
    {
      decoded: {
        botUserId: BOT,
        sourceId: "Rb1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6",
        sourceType: "room",
      },
    },
  ],
  isDM: {
    fn: (id) => adapter.isDM(id),
    dmThreadId: `line:${BOT}:user:${USER}`,
    nonDmThreadId: `line:${BOT}:group:Ca56f94637c4a1b2c3d4e5f60718293a4`,
  },
});

/** A signed webhook carrying one text message from `userId`. */
function textWebhook(userId: string, messageId: string): Request {
  const body = JSON.stringify({
    destination: BOT,
    events: [
      {
        deliveryContext: { isRedelivery: false },
        message: {
          id: messageId,
          quoteToken: "q",
          text: "hello",
          type: "text",
        },
        mode: "active",
        replyToken: "8cf9239d56244f4197887e939187e19e",
        source: { type: "user", userId },
        timestamp: 1_760_000_000_000,
        type: "message",
        webhookEventId: `01J${messageId.padStart(23, "0")}`,
      },
    ],
  });
  return new Request("https://bot.example.com/api/webhooks/line", {
    body,
    headers: {
      "content-type": "application/json",
      "x-line-signature": computeSignature(SECRET, body),
    },
    method: "POST",
  });
}

beforeEach(() => {
  // Profile lookups during message intake must never reach the network.
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(null, { status: 404 }))
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

selfMessageContract({
  name: "line",
  setup: async () => {
    const chat = createMockChatInstance();
    const selfAdapter = new LineAdapter({
      botUserId: BOT,
      channelAccessToken: "contract-token",
      channelSecret: SECRET,
      logger: mockLogger,
      resolveProfiles: false,
    });
    await selfAdapter.initialize(chat);
    return { adapter: selfAdapter, chat };
  },
  makeOtherMessageRequest: () => textWebhook(USER, "500000000000001"),
  makeSelfMessageRequest: () => textWebhook(BOT, "500000000000002"),
});
