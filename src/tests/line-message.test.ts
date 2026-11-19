import { createMockState } from "@chat-adapter/tests";
import {
  Message,
  type MessageData,
  parseMarkdown,
  reviver,
  type SerializedMessage,
  ThreadHistoryCache,
} from "chat";
import { describe, expect, it } from "vitest";
import {
  getLineMessageData,
  isLineMessage,
  LineMessage,
  type LineMessageData,
} from "../format/line-message";
import type { LineRawMessage } from "../index";
import type {
  LineAudioMessageContent,
  LineFileMessageContent,
  LineImageMessageContent,
  LineLocationMessageContent,
  LineMessageContent,
  LineMessageEditedEvent,
  LineMessageEvent,
  LineSource,
  LineStickerMessageContent,
  LineTextMessageContent,
  LineVideoMessageContent,
} from "../types";

// ---------------------------------------------------------------------------
// Fixtures (shapes from the webhook reference examples)
// ---------------------------------------------------------------------------

const BOT_ID = `U${"b".repeat(32)}`;
const USER_ID = `U${"a".repeat(32)}`;
const FRIEND_ID = `U${"f".repeat(32)}`;
const GROUP_ID = `C${"c".repeat(32)}`;
const THREAD_ID = `line:${BOT_ID}:group:${GROUP_ID}`;
const WEBHOOK_EVENT_ID = "01FZ74A0TDDPYRVKNK77XKC3ZR";

const GROUP_SOURCE: LineSource = {
  groupId: GROUP_ID,
  type: "group",
  userId: USER_ID,
};

/** Registered by `@workflow/serde`, which Chat SDK's `Message` uses. */
const WORKFLOW_SERIALIZE = Symbol.for("workflow-serialize");
const WORKFLOW_DESERIALIZE = Symbol.for("workflow-deserialize");

const TEXT = "@All @Bot @Alice hi (love)";

const textContent: LineTextMessageContent = {
  emojis: [
    {
      emojiId: "001",
      index: 20,
      length: 6,
      productId: "5ac1bfd5040ab15980c9b435",
    },
  ],
  id: "468789577898262530",
  markAsReadToken: "read-token-text",
  mention: {
    mentionees: [
      { index: 0, length: 4, type: "all" },
      // LINE flags the bot with isSelf; the bot's own user ID may be absent.
      { index: 5, isSelf: true, length: 4, type: "user" },
      { index: 10, isSelf: false, length: 6, type: "user", userId: FRIEND_ID },
    ],
  },
  quoteToken: "quote-token-text",
  quotedMessageId: "468789532432007169",
  text: TEXT,
  type: "text",
};

const stickerContent: LineStickerMessageContent = {
  id: "325708",
  keywords: ["cony", "sally", "Hello"],
  markAsReadToken: "read-token-sticker",
  packageId: "1",
  quoteToken: "quote-token-sticker",
  quotedMessageId: "468789532432007169",
  stickerId: "1",
  stickerResourceType: "MESSAGE",
  text: "Let's hang out this weekend!",
  type: "sticker",
};

const locationContent: LineLocationMessageContent = {
  address: "1-3 Kioicho, Chiyoda-ku, Tokyo, 102-8282, Japan",
  id: "325708",
  latitude: 35.67966,
  longitude: 139.73669,
  title: "my location",
  type: "location",
};

const imageContent: LineImageMessageContent = {
  contentProvider: {
    originalContentUrl: "https://cdn.example.com/original.jpg",
    previewImageUrl: "https://cdn.example.com/preview.jpg",
    type: "external",
  },
  id: "354718705033693859",
  imageSet: {
    id: "E005D41A7288F41B65593ED38FF6E9834B046AB36A37921A56BC236F13A91855",
    index: 1,
    total: 2,
  },
  quoteToken: "quote-token-image",
  type: "image",
};

const videoContent: LineVideoMessageContent = {
  contentProvider: { type: "line" },
  duration: 60_000,
  id: "325708",
  quoteToken: "quote-token-video",
  type: "video",
};

const audioContent: LineAudioMessageContent = {
  contentProvider: { type: "line" },
  duration: 60_000,
  id: "325709",
  type: "audio",
};

const fileContent: LineFileMessageContent = {
  fileName: "report.pdf",
  fileSize: 2138,
  id: "325710",
  markAsReadToken: "read-token-file",
  type: "file",
};

function messageEvent(
  message: LineMessageContent,
  overrides: Partial<LineMessageEvent> = {}
): LineMessageEvent {
  return {
    deliveryContext: { isRedelivery: false },
    message,
    mode: "active",
    replyToken: "nHuyWiB7yP5Zw52FIkcQobQuGDXCTA",
    source: GROUP_SOURCE,
    timestamp: 1_700_000_000_000,
    type: "message",
    webhookEventId: WEBHOOK_EVENT_ID,
    ...overrides,
  };
}

/** `message.raw` as the adapter builds it for an inbound event. */
function inboundRaw(
  event: LineMessageEditedEvent | LineMessageEvent
): LineRawMessage {
  return { destination: BOT_ID, event, source: event.source ?? GROUP_SOURCE };
}

/** `message.raw` of a message the bot sent: no inbound event. */
const OUTBOUND_RAW: LineRawMessage = {
  destination: BOT_ID,
  requestIds: ["req-1"],
  sentMessages: [{ id: "468789999999999999", quoteToken: "quote-token-out" }],
  source: GROUP_SOURCE,
};

function messageData<TRaw>(raw: TRaw, text = "hello"): MessageData<TRaw> {
  return {
    attachments: [],
    author: {
      fullName: "Alice",
      isBot: false,
      isMe: false,
      userId: USER_ID,
      userName: "Alice",
    },
    formatted: parseMarkdown(text),
    id: "468789577898262530",
    isMention: true,
    metadata: { dateSent: new Date(1_700_000_000_000), edited: false },
    raw,
    text,
    threadId: THREAD_ID,
  };
}

function lineMessageOf(
  content: LineMessageContent,
  overrides?: Partial<LineMessageEvent>
): LineMessage {
  return new LineMessage(
    messageData(inboundRaw(messageEvent(content, overrides)))
  );
}

function dataOf(
  content: LineMessageContent,
  overrides?: Partial<LineMessageEvent>
): LineMessageData | null {
  return getLineMessageData({
    raw: inboundRaw(messageEvent(content, overrides)),
  });
}

/** A payload outside the typings, as an old or malformed webhook sends it. */
function loose(content: Record<string, unknown>): LineMessageContent {
  return content as unknown as LineMessageContent;
}

/** Fields every inbound message reports, for exact comparisons. */
const COMMON = {
  edited: false,
  emojis: [],
  isRedelivery: false,
  mentions: [],
  mentionsAll: false,
  mentionsBot: false,
  source: GROUP_SOURCE,
  webhookEventId: WEBHOOK_EVENT_ID,
} as const;

// ---------------------------------------------------------------------------
// getLineMessageData
// ---------------------------------------------------------------------------

describe("getLineMessageData", () => {
  describe("content types", () => {
    it("reads a text message with user and @All mentions and LINE emoji", () => {
      expect(dataOf(textContent)).toStrictEqual({
        ...COMMON,
        emojis: [
          {
            emojiId: "001",
            index: 20,
            length: 6,
            productId: "5ac1bfd5040ab15980c9b435",
          },
        ],
        markAsReadToken: "read-token-text",
        mentions: [
          { index: 0, isSelf: false, length: 4, type: "all" },
          { index: 5, isSelf: true, length: 4, type: "user" },
          {
            index: 10,
            isSelf: false,
            length: 6,
            type: "user",
            userId: FRIEND_ID,
          },
        ],
        mentionsAll: true,
        mentionsBot: true,
        messageId: "468789577898262530",
        quoteToken: "quote-token-text",
        quotedMessageId: "468789532432007169",
        text: TEXT,
        type: "text",
      });
    });

    it("locates mentions and emoji by their spans in the text", () => {
      const data = dataOf(textContent);
      const spans = (items: Array<{ index: number; length: number }>) =>
        items.map(({ index, length }) => TEXT.slice(index, index + length));

      expect(spans(data?.mentions ?? [])).toEqual(["@All", "@Bot", "@Alice"]);
      expect(spans(data?.emojis ?? [])).toEqual(["(love)"]);
    });

    it("reads a sticker message", () => {
      expect(dataOf(stickerContent)).toStrictEqual({
        ...COMMON,
        markAsReadToken: "read-token-sticker",
        messageId: "325708",
        quoteToken: "quote-token-sticker",
        quotedMessageId: "468789532432007169",
        sticker: {
          keywords: ["cony", "sally", "Hello"],
          packageId: "1",
          resourceType: "MESSAGE",
          stickerId: "1",
          text: "Let's hang out this weekend!",
        },
        type: "sticker",
      });
    });

    it("reads a location message", () => {
      expect(dataOf(locationContent)).toStrictEqual({
        ...COMMON,
        location: {
          address: "1-3 Kioicho, Chiyoda-ku, Tokyo, 102-8282, Japan",
          latitude: 35.67966,
          longitude: 139.73669,
          title: "my location",
        },
        messageId: "325708",
        type: "location",
      });
    });

    it("reads an image message with its image set and external provider", () => {
      expect(dataOf(imageContent)).toStrictEqual({
        ...COMMON,
        media: {
          contentProvider: {
            originalContentUrl: "https://cdn.example.com/original.jpg",
            previewImageUrl: "https://cdn.example.com/preview.jpg",
            type: "external",
          },
          imageSet: {
            id: "E005D41A7288F41B65593ED38FF6E9834B046AB36A37921A56BC236F13A91855",
            index: 1,
            total: 2,
          },
          kind: "image",
        },
        messageId: "354718705033693859",
        quoteToken: "quote-token-image",
        type: "image",
      });
    });

    it("reads a video message", () => {
      expect(dataOf(videoContent)).toStrictEqual({
        ...COMMON,
        media: {
          contentProvider: { type: "line" },
          duration: 60_000,
          kind: "video",
        },
        messageId: "325708",
        quoteToken: "quote-token-video",
        type: "video",
      });
    });

    it("reads an audio message", () => {
      expect(dataOf(audioContent)).toStrictEqual({
        ...COMMON,
        media: {
          contentProvider: { type: "line" },
          duration: 60_000,
          kind: "audio",
        },
        messageId: "325709",
        type: "audio",
      });
    });

    it("reads a file message as LINE-hosted media", () => {
      expect(dataOf(fileContent)).toStrictEqual({
        ...COMMON,
        markAsReadToken: "read-token-file",
        media: {
          contentProvider: { type: "line" },
          fileName: "report.pdf",
          fileSize: 2138,
          kind: "file",
        },
        messageId: "325710",
        type: "file",
      });
    });

    it("reads a messageEdited event as an edit with the new text", () => {
      const event: LineMessageEditedEvent = {
        ...messageEvent(textContent),
        message: {
          id: "468789577898262530",
          quoteToken: "quote-token-edited",
          text: "Good evening!",
          type: "text",
        },
        type: "messageEdited",
      };

      expect(getLineMessageData({ raw: inboundRaw(event) })).toStrictEqual({
        ...COMMON,
        edited: true,
        messageId: "468789577898262530",
        quoteToken: "quote-token-edited",
        text: "Good evening!",
        type: "text",
      });
    });
  });

  describe("mentions", () => {
    const withMentionees = (
      mentionees: NonNullable<LineTextMessageContent["mention"]>["mentionees"]
    ) => dataOf({ ...textContent, mention: { mentionees } });

    it("reports the bot through isSelf alone", () => {
      const data = withMentionees([
        { index: 5, isSelf: true, length: 4, type: "user" },
      ]);

      expect(data?.mentionsBot).toBe(true);
      expect(data?.mentionsAll).toBe(false);
      expect(data?.mentions).toStrictEqual([
        { index: 5, isSelf: true, length: 4, type: "user" },
      ]);
    });

    it("reports the bot when the mentioned ID is the webhook destination", () => {
      const data = withMentionees([
        { index: 5, length: 4, type: "user", userId: BOT_ID },
      ]);

      expect(data?.mentionsBot).toBe(true);
      expect(data?.mentions[0]?.isSelf).toBe(true);
    });

    it("does not count @All as mentioning the bot", () => {
      const data = withMentionees([{ index: 0, length: 4, type: "all" }]);

      expect(data?.mentionsAll).toBe(true);
      expect(data?.mentionsBot).toBe(false);
      expect(data?.mentions).toStrictEqual([
        { index: 0, isSelf: false, length: 4, type: "all" },
      ]);
    });

    it("reports neither for another user's mention", () => {
      const data = withMentionees([
        {
          index: 10,
          isSelf: false,
          length: 6,
          type: "user",
          userId: FRIEND_ID,
        },
      ]);

      expect(data?.mentionsBot).toBe(false);
      expect(data?.mentionsAll).toBe(false);
    });

    it("reports no mentions on a plain text message", () => {
      const data = dataOf({ id: "1", text: "hi", type: "text" });

      expect(data?.mentions).toStrictEqual([]);
      expect(data?.emojis).toStrictEqual([]);
      expect(data?.mentionsBot).toBe(false);
    });
  });

  describe("event context", () => {
    it("reports a redelivered event", () => {
      const data = dataOf(textContent, {
        deliveryContext: { isRedelivery: true },
      });

      expect(data?.isRedelivery).toBe(true);
      expect(data?.webhookEventId).toBe(WEBHOOK_EVENT_ID);
    });

    it("treats a missing delivery context and event ID as a first delivery", () => {
      const data = dataOf(textContent, {
        deliveryContext: undefined,
        webhookEventId: undefined,
      });

      expect(data?.isRedelivery).toBe(false);
      expect(data).not.toHaveProperty("webhookEventId");
    });

    it("reads a 1:1 source", () => {
      const source: LineSource = { type: "user", userId: USER_ID };
      const data = getLineMessageData({
        raw: inboundRaw(messageEvent(textContent, { source })),
      });

      expect(data?.source).toStrictEqual({ type: "user", userId: USER_ID });
    });

    it("reads a room source without a userId", () => {
      const source: LineSource = { roomId: `R${"d".repeat(32)}`, type: "room" };
      const data = getLineMessageData({
        raw: inboundRaw(messageEvent(textContent, { source })),
      });

      expect(data?.source).toStrictEqual(source);
    });

    it("falls back to the event's source when raw has none", () => {
      const event = messageEvent(textContent);
      const data = getLineMessageData({
        raw: { destination: BOT_ID, event },
      });

      expect(data?.source).toStrictEqual(GROUP_SOURCE);
    });
  });

  describe("serialized and rehydrated messages", () => {
    it("reads the serialized form of a message", () => {
      const message = lineMessageOf(textContent);

      expect(getLineMessageData(message.toJSON())).toStrictEqual(
        getLineMessageData(message)
      );
    });

    it("reads a message after a JSON round trip without revival", () => {
      const message = lineMessageOf(stickerContent);
      const plain: unknown = JSON.parse(JSON.stringify(message));

      expect(getLineMessageData(plain as { raw?: unknown })).toStrictEqual(
        getLineMessageData(message)
      );
    });
  });

  describe("returns fresh copies", () => {
    it("never shares objects with raw", () => {
      const message = lineMessageOf(textContent);
      const data = getLineMessageData(message);

      expect(data?.emojis[0]).not.toBe(textContent.emojis?.[0]);
      expect(data?.source).not.toBe(message.raw.source);

      data?.mentions.push({ index: 0, isSelf: true, length: 1, type: "user" });
      if (data) {
        data.source.userId = "changed";
      }

      expect(getLineMessageData(message)).toStrictEqual(
        getLineMessageData(lineMessageOf(textContent))
      );
      expect(textContent.mention?.mentionees).toHaveLength(3);
      expect(message.raw.source.userId).toBe(USER_ID);
    });
  });

  describe("payloads it does not read", () => {
    it("returns null for a message the bot sent", () => {
      expect(getLineMessageData({ raw: OUTBOUND_RAW })).toBeNull();
      expect(
        getLineMessageData(new Message(messageData(OUTBOUND_RAW)))
      ).toBeNull();
    });

    it.each([
      ["null", null],
      ["undefined", undefined],
      ["a string", "raw"],
      ["a number", 42],
      ["an array", []],
      ["an empty object", {}],
    ])("returns null when raw is %s", (_label, raw) => {
      expect(getLineMessageData({ raw })).toBeNull();
    });

    it("returns null when there is no message at all", () => {
      expect(getLineMessageData({})).toBeNull();
      expect(
        getLineMessageData(null as unknown as { raw?: unknown })
      ).toBeNull();
      expect(
        getLineMessageData(undefined as unknown as { raw?: unknown })
      ).toBeNull();
    });

    it("returns null for events that carry no message", () => {
      const postback = {
        destination: BOT_ID,
        event: {
          postback: { data: "action=buy" },
          source: GROUP_SOURCE,
          timestamp: 1,
          type: "postback",
        },
        source: GROUP_SOURCE,
      };
      const withoutMessage = {
        destination: BOT_ID,
        event: { source: GROUP_SOURCE, timestamp: 1, type: "message" },
        source: GROUP_SOURCE,
      };

      expect(getLineMessageData({ raw: postback })).toBeNull();
      expect(getLineMessageData({ raw: withoutMessage })).toBeNull();
    });

    it("returns null for a message without an ID or of an unknown type", () => {
      expect(dataOf(loose({ text: "hi", type: "text" }))).toBeNull();
      expect(dataOf(loose({ id: "", text: "hi", type: "text" }))).toBeNull();
      expect(dataOf(loose({ id: "1", type: "hologram" }))).toBeNull();
    });

    it("returns null without a usable source", () => {
      const event = messageEvent(textContent, { source: undefined });

      expect(
        getLineMessageData({ raw: { destination: BOT_ID, event } })
      ).toBeNull();
      expect(
        getLineMessageData({
          raw: { destination: BOT_ID, event, source: { type: "channel" } },
        })
      ).toBeNull();
    });
  });

  describe("malformed parts", () => {
    it("skips mentionees and emoji without a usable position or ID", () => {
      const data = dataOf(
        loose({
          emojis: [
            { emojiId: "001", index: 0, length: 6 },
            { emojiId: "001", index: -1, length: 6, productId: "p" },
            { emojiId: "002", index: 7, length: 6, productId: "p" },
          ],
          id: "1",
          mention: {
            mentionees: [
              null,
              { index: "0", length: 4, type: "all" },
              { index: 0, length: 0, type: "user" },
              { index: 1, length: 2, type: "group" },
              { index: 3, length: 2, type: "user", userId: "" },
            ],
          },
          text: "@a @b (love) (love)",
          type: "text",
        })
      );

      expect(data?.mentions).toStrictEqual([
        { index: 3, isSelf: false, length: 2, type: "user" },
      ]);
      expect(data?.emojis).toStrictEqual([
        { emojiId: "002", index: 7, length: 6, productId: "p" },
      ]);
    });

    it("ignores a mention property that is not an object", () => {
      const data = dataOf(
        loose({ id: "1", mention: "@bot", text: "@bot", type: "text" })
      );

      expect(data?.mentions).toStrictEqual([]);
    });

    it("reports a sticker without a resource type as STATIC", () => {
      const data = dataOf(
        loose({ id: "1", packageId: "446", stickerId: "1988", type: "sticker" })
      );

      expect(data?.sticker).toStrictEqual({
        packageId: "446",
        resourceType: "STATIC",
        stickerId: "1988",
      });
    });

    it("keeps only string keywords and drops a sticker without IDs", () => {
      const keywords = dataOf(
        loose({
          id: "1",
          keywords: ["cony", 7, null, "sally"],
          packageId: "446",
          stickerId: "1988",
          stickerResourceType: "STATIC",
          type: "sticker",
        })
      );
      const noIds = dataOf(
        loose({ id: "1", stickerResourceType: "STATIC", type: "sticker" })
      );

      expect(keywords?.sticker?.keywords).toStrictEqual(["cony", "sally"]);
      expect(noIds?.type).toBe("sticker");
      expect(noIds).not.toHaveProperty("sticker");
    });

    it("reads a location without a title or address", () => {
      const data = dataOf({
        id: "1",
        latitude: 13.7563,
        longitude: 100.5018,
        type: "location",
      });

      expect(data?.location).toStrictEqual({
        latitude: 13.7563,
        longitude: 100.5018,
      });
    });

    it("drops a location whose coordinates are not numbers", () => {
      const data = dataOf(
        loose({ id: "1", latitude: "13.7", longitude: null, type: "location" })
      );

      expect(data?.type).toBe("location");
      expect(data).not.toHaveProperty("location");
    });

    it("treats media without a content provider as LINE-hosted", () => {
      const data = dataOf(loose({ id: "1", type: "image" }));

      expect(data?.media).toStrictEqual({
        contentProvider: { type: "line" },
        kind: "image",
      });
    });

    it("drops durations, sizes, and image sets that are not valid", () => {
      const video = dataOf(
        loose({
          contentProvider: { type: "line" },
          duration: -5,
          id: "1",
          type: "video",
        })
      );
      const file = dataOf(
        loose({ fileName: "", fileSize: 1.5, id: "2", type: "file" })
      );
      const image = dataOf(
        loose({
          contentProvider: { type: "line" },
          id: "3",
          imageSet: { index: 1, total: 2 },
          type: "image",
        })
      );

      expect(video?.media).toStrictEqual({
        contentProvider: { type: "line" },
        kind: "video",
      });
      expect(file?.media).toStrictEqual({
        contentProvider: { type: "line" },
        kind: "file",
      });
      expect(image?.media).toStrictEqual({
        contentProvider: { type: "line" },
        kind: "image",
      });
    });

    it("ignores empty tokens", () => {
      const data = dataOf(
        loose({
          id: "1",
          markAsReadToken: "",
          quoteToken: "",
          quotedMessageId: "",
          text: "hi",
          type: "text",
        })
      );

      expect(data).not.toHaveProperty("quoteToken");
      expect(data).not.toHaveProperty("quotedMessageId");
      expect(data).not.toHaveProperty("markAsReadToken");
    });
  });
});

// ---------------------------------------------------------------------------
// LineMessage
// ---------------------------------------------------------------------------

describe("LineMessage", () => {
  it("is a Chat SDK Message", () => {
    const message = lineMessageOf(textContent);

    expect(message).toBeInstanceOf(Message);
    expect(message.text).toBe("hello");
    expect(message.raw.event?.message.id).toBe("468789577898262530");
  });

  it("exposes text-message data as getters", () => {
    const message = lineMessageOf(textContent);
    const data = getLineMessageData(message);

    expect(message.mentions).toStrictEqual(data?.mentions);
    expect(message.mentionsBot).toBe(true);
    expect(message.mentionsAll).toBe(true);
    expect(message.emojis).toStrictEqual(data?.emojis);
    expect(message.quoteToken).toBe("quote-token-text");
    expect(message.quotedMessageId).toBe("468789532432007169");
    expect(message.markAsReadToken).toBe("read-token-text");
    expect(message.sticker).toBeUndefined();
    expect(message.location).toBeUndefined();
    expect(message.media).toBeUndefined();
  });

  it("exposes sticker, location, and media data as getters", () => {
    expect(lineMessageOf(stickerContent).sticker).toStrictEqual({
      keywords: ["cony", "sally", "Hello"],
      packageId: "1",
      resourceType: "MESSAGE",
      stickerId: "1",
      text: "Let's hang out this weekend!",
    });
    expect(lineMessageOf(locationContent).location).toStrictEqual({
      address: "1-3 Kioicho, Chiyoda-ku, Tokyo, 102-8282, Japan",
      latitude: 35.67966,
      longitude: 139.73669,
      title: "my location",
    });
    expect(lineMessageOf(imageContent).media?.imageSet?.total).toBe(2);
    expect(lineMessageOf(fileContent).media).toStrictEqual({
      contentProvider: { type: "line" },
      fileName: "report.pdf",
      fileSize: 2138,
      kind: "file",
    });
  });

  it("falls back to empty values when raw holds no inbound event", () => {
    const message = new LineMessage(messageData(OUTBOUND_RAW));

    expect(message.mentions).toStrictEqual([]);
    expect(message.emojis).toStrictEqual([]);
    expect(message.mentionsBot).toBe(false);
    expect(message.mentionsAll).toBe(false);
    expect(message.sticker).toBeUndefined();
    expect(message.location).toBeUndefined();
    expect(message.media).toBeUndefined();
    expect(message.quoteToken).toBeUndefined();
    expect(message.quotedMessageId).toBeUndefined();
    expect(message.markAsReadToken).toBeUndefined();
  });

  it("stays correct when raw is replaced", () => {
    const message = lineMessageOf(textContent);
    message.raw = inboundRaw(messageEvent(stickerContent));

    expect(message.mentions).toStrictEqual([]);
    expect(message.sticker?.stickerId).toBe("1");
    expect(message.quoteToken).toBe("quote-token-sticker");
  });

  it("keeps its getters read-only", () => {
    const message = lineMessageOf(textContent);

    expect(Reflect.set(message, "mentionsBot", false)).toBe(false);
    expect(Reflect.set(message, "quoteToken", "forged")).toBe(false);
    expect(message.mentionsBot).toBe(true);
    expect(message.quoteToken).toBe("quote-token-text");
  });
});

// ---------------------------------------------------------------------------
// Serialization through Chat SDK
// ---------------------------------------------------------------------------

describe("LineMessage serialization", () => {
  const raw = inboundRaw(messageEvent(textContent));
  const plain = new Message(messageData(raw, TEXT));
  const line = new LineMessage(messageData(raw, TEXT));

  it("adds no properties of its own", () => {
    // What for...in adds to Object.keys: enumerable keys up the prototype chain.
    const inheritedKeys = (value: object): string[] => {
      const keys: string[] = [];
      for (const key in value) {
        if (!Object.hasOwn(value, key)) {
          keys.push(key);
        }
      }
      return keys;
    };

    expect(Reflect.ownKeys(line)).toStrictEqual(Reflect.ownKeys(plain));
    expect(Object.keys(line)).toStrictEqual(Object.keys(plain));
    expect(Object.getOwnPropertySymbols(line)).toStrictEqual([]);
    expect(inheritedKeys(line)).toStrictEqual(inheritedKeys(plain));
    expect({ ...line }).toStrictEqual({ ...plain });
  });

  it("serializes exactly like a plain Message", () => {
    expect(line.toJSON()).toStrictEqual(plain.toJSON());
    expect(JSON.stringify(line)).toBe(JSON.stringify(plain));
  });

  it("revives through Chat SDK's reviver as a plain Message with the same data", () => {
    const payload = JSON.parse(JSON.stringify({ message: line }), reviver) as {
      message: Message<LineRawMessage>;
    };

    expect(payload.message).toBeInstanceOf(Message);
    expect(payload.message).not.toBeInstanceOf(LineMessage);
    expect(payload.message.metadata.dateSent).toBeInstanceOf(Date);
    expect(getLineMessageData(payload.message)).toStrictEqual(
      getLineMessageData(line)
    );
  });

  it("revives through Message.fromJSON, as Chat SDK queues do", () => {
    const serialized: SerializedMessage = JSON.parse(
      JSON.stringify(line.toJSON())
    );
    const revived = Message.fromJSON<LineRawMessage>(serialized);

    expect(revived.toJSON()).toStrictEqual(line.toJSON());
    expect(getLineMessageData(revived)).toStrictEqual(getLineMessageData(line));
  });

  it("keeps Message's workflow serializer and revives as a plain Message", () => {
    // A subclass serializer would need its own Workflow class registration.
    expect(Object.hasOwn(LineMessage, WORKFLOW_SERIALIZE)).toBe(false);
    expect(Object.hasOwn(LineMessage, WORKFLOW_DESERIALIZE)).toBe(false);

    // Workflow finds the serializer on the instance's constructor chain and
    // revives with the class registered for it, which is Message.
    const serialize = Reflect.get(line.constructor, WORKFLOW_SERIALIZE) as (
      instance: Message
    ) => SerializedMessage;
    const deserialize = Reflect.get(Message, WORKFLOW_DESERIALIZE) as (
      data: SerializedMessage
    ) => Message;
    expect(serialize).toBe(Reflect.get(Message, WORKFLOW_SERIALIZE));

    const data = serialize.call(line.constructor, line);
    const revived = deserialize.call(Message, JSON.parse(JSON.stringify(data)));

    expect(data).toStrictEqual(plain.toJSON());
    expect(revived).toBeInstanceOf(Message);
    expect(getLineMessageData(revived)).toStrictEqual(getLineMessageData(line));
  });

  it("carries no LINE data once read back from thread history", async () => {
    const history = new ThreadHistoryCache(createMockState());
    await history.append(THREAD_ID, line);
    const [stored] = await history.getMessages(THREAD_ID);

    // Chat SDK nulls `raw` before persisting history.
    expect(stored?.text).toBe(TEXT);
    expect(stored?.raw).toBeNull();
    expect(getLineMessageData(stored ?? {})).toBeNull();
    expect(getLineMessageData(line)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// isLineMessage
// ---------------------------------------------------------------------------

describe("isLineMessage", () => {
  const raw = inboundRaw(messageEvent(textContent));

  it("is true for a LineMessage", () => {
    expect(isLineMessage(new LineMessage(messageData(raw)))).toBe(true);
  });

  it("is false for a plain Message, even with LINE raw data", () => {
    expect(isLineMessage(new Message(messageData(raw)))).toBe(false);
  });

  it.each([
    ["the serialized form", new LineMessage(messageData(raw)).toJSON()],
    ["a plain object", { raw }],
    ["null", null],
    ["undefined", undefined],
    ["a string", "message"],
  ])("is false for %s", (_label, value) => {
    expect(isLineMessage(value)).toBe(false);
  });

  it("recognizes a LineMessage from another copy of this package", () => {
    class ForeignLineMessage extends Message<LineRawMessage> {}
    Object.defineProperty(
      ForeignLineMessage.prototype,
      Symbol.for("@m-intelligence/chat-adapter-line.LineMessage"),
      { value: true }
    );

    expect(isLineMessage(new ForeignLineMessage(messageData(raw)))).toBe(true);
  });

  it("keeps the brand off instances", () => {
    const brand = Symbol.for("@m-intelligence/chat-adapter-line.LineMessage");

    expect(
      Object.getOwnPropertyDescriptor(LineMessage.prototype, brand)?.enumerable
    ).toBe(false);
    expect(Object.hasOwn(new LineMessage(messageData(raw)), brand)).toBe(false);
  });
});
