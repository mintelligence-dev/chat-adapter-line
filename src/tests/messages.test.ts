import { ValidationError } from "@chat-adapter/shared";
import { createMockAdapter, createMockState } from "@chat-adapter/tests";
import { Card, isPostableObject, parseMarkdown, ThreadImpl } from "chat";
import { describe, expect, it, vi } from "vitest";
import { flexByteSize } from "../format/flex";
import {
  cameraAction,
  cameraRollAction,
  clipboardAction,
  datetimePickerAction,
  escapeTextV2,
  hasMentionSubstitution,
  isLineMessagesPostData,
  isQuotableMessage,
  LINE_MESSAGES_KIND,
  type LineImagemapInput,
  LineMessagesPostable,
  lineAudio,
  lineCoupon,
  lineEmoji,
  lineFlex,
  lineImage,
  lineImagemap,
  lineLocation,
  lineMention,
  lineMentionAll,
  lineMessageFallbackText,
  linePostable,
  lineSticker,
  lineTemplate,
  lineText,
  lineTextV2,
  lineVideo,
  locationAction,
  messageAction,
  nativePostableToMessages,
  postableQuoteToken,
  postbackAction,
  QUICK_REPLY_ITEM_LIMIT,
  QUICK_REPLY_LABEL_LIMIT,
  quickReplyItem,
  richMenuSwitchAction,
  uriAction,
  validateLineMessage,
  validateLineMessages,
  withQuickReplies,
  withSender,
} from "../format/messages";
import type {
  LineAction,
  LineFlexBubble,
  LineFlexCarousel,
  LineFlexComponent,
  LineImagemapAction,
  LineOutboundMessage,
  LineSubstitution,
  LineTemplate,
} from "../types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const IMAGE_URL = "https://example.com/image.png";
const PREVIEW_URL = "https://example.com/preview.png";
const USER_ID = "U4af4980629a1b2c3d4e5f60718293a4b";
const PRODUCT_ID = "5ac1bfd5040ab15980c9b435";

/** Assert `run` throws a LINE `ValidationError` whose message contains `text`. */
function expectInvalid(run: () => unknown, text: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  // biome-ignore lint/suspicious/noMisplacedAssertion: helper function used in tests
  expect(caught).toBeInstanceOf(ValidationError);
  // biome-ignore lint/suspicious/noMisplacedAssertion: helper function used in tests
  expect((caught as ValidationError).adapter).toBe("line");
  // biome-ignore lint/suspicious/noMisplacedAssertion: helper function used in tests
  expect((caught as Error).message).toContain(text);
}

/** An HTTPS URL exactly `length` characters long. */
function httpsUrl(length: number): string {
  const base = "https://example.com/";
  return base + "a".repeat(length - base.length);
}

/** A URI exactly `length` characters long. */
function linkUri(length: number): string {
  const base = "https://example.com/?q=";
  return base + "a".repeat(length - base.length);
}

function textBubble(text: string): LineFlexBubble {
  return {
    body: {
      contents: [{ text, type: "text" }],
      layout: "vertical",
      type: "box",
    },
    type: "bubble",
  };
}

/** A bubble whose JSON is exactly `bytes` long. */
function bubbleOfBytes(bytes: number): LineFlexBubble {
  return textBubble("a".repeat(bytes - flexByteSize(textBubble(""))));
}

/** A two-bubble carousel whose JSON is exactly `bytes` long, each bubble under 30 KB. */
function carouselOfBytes(bytes: number): LineFlexCarousel {
  const first = bubbleOfBytes(25_000);
  const base = flexByteSize({
    contents: [first, textBubble("")],
    type: "carousel",
  });
  return {
    contents: [first, textBubble("a".repeat(bytes - base))],
    type: "carousel",
  };
}

function bubbleWith(component: LineFlexComponent): LineFlexBubble {
  return {
    body: { contents: [component], layout: "vertical", type: "box" },
    type: "bubble",
  };
}

function textV2(text: string, substitution?: Record<string, LineSubstitution>) {
  return substitution === undefined
    ? { text, type: "textV2" }
    : { substitution, text, type: "textV2" };
}

const mention = (index: number): LineSubstitution => ({
  mentionee: { type: "user", userId: `U${index}` },
  type: "mention",
});

const emoji: LineSubstitution = {
  emojiId: "001",
  productId: PRODUCT_ID,
  type: "emoji",
};

const tapArea = { height: 520, width: 1040, x: 0, y: 0 };

function imagemapInput(
  overrides: Partial<LineImagemapInput> = {}
): LineImagemapInput {
  return {
    actions: [{ area: tapArea, linkUri: "https://example.com", type: "uri" }],
    altText: "Menu",
    baseSize: { height: 1040 },
    baseUrl: "https://example.com/imagemap",
    ...overrides,
  };
}

function buttons(overrides: Record<string, unknown> = {}): LineTemplate {
  return {
    actions: [messageAction("Yes")],
    text: "Pick one",
    type: "buttons",
    ...overrides,
  };
}

function column(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return { actions: [messageAction("Yes")], text: "Column", ...overrides };
}

function carousel(columns: Record<string, unknown>[]): LineTemplate {
  return { columns, type: "carousel" };
}

// ---------------------------------------------------------------------------
// Text message (v2)
// ---------------------------------------------------------------------------

describe("escapeTextV2", () => {
  it("doubles both braces", () => {
    expect(escapeTextV2("a {b} }{")).toBe("a {{b}} }}{{");
  });

  it("leaves text without braces alone", () => {
    expect(escapeTextV2("Hello, world")).toBe("Hello, world");
  });

  it("produces text that reads back as the original", () => {
    const message = lineTextV2(`${escapeTextV2("{json: 1}")} {user}`, {
      user: lineMention(USER_ID),
    });
    expect(lineMessageFallbackText(message)).toBe("{json: 1} @user");
  });
});

describe("substitution builders", () => {
  it("builds a user mention", () => {
    expect(lineMention(USER_ID)).toStrictEqual({
      mentionee: { type: "user", userId: USER_ID },
      type: "mention",
    });
  });

  it("builds an all-members mention", () => {
    expect(lineMentionAll()).toStrictEqual({
      mentionee: { type: "all" },
      type: "mention",
    });
  });

  it("builds a LINE emoji", () => {
    expect(lineEmoji(PRODUCT_ID, "001")).toStrictEqual({
      emojiId: "001",
      productId: PRODUCT_ID,
      type: "emoji",
    });
  });

  it("rejects empty IDs", () => {
    expectInvalid(
      () => lineMention(""),
      "mention.mentionee.userId must not be empty"
    );
    expectInvalid(
      () => lineEmoji("", "001"),
      "emoji.productId must not be empty"
    );
    expectInvalid(
      () => lineEmoji(PRODUCT_ID, ""),
      "emoji.emojiId must not be empty"
    );
  });
});

describe("lineTextV2", () => {
  it("builds the documented example", () => {
    const message = lineTextV2(
      "Welcome, {user1}! {laugh}\n{everyone} There is a newcomer!",
      {
        everyone: lineMentionAll(),
        laugh: lineEmoji("5a8555cfe6256cc92ea23c2a", "002"),
        user1: lineMention(USER_ID),
      }
    );
    expect(message.type).toBe("textV2");
    expect(Object.keys(message.substitution ?? {})).toEqual([
      "everyone",
      "laugh",
      "user1",
    ]);
    expect(lineMessageFallbackText(message)).toBe(
      "Welcome, @user! (emoji)\n@All There is a newcomer!"
    );
  });

  it("accepts a template without placeholders or substitution", () => {
    expect(lineTextV2("Just {{braces}}")).toStrictEqual({
      text: "Just {{braces}}",
      type: "textV2",
    });
  });

  it("copies the substitution and sets quoteToken", () => {
    const substitution = { user: lineMention(USER_ID) };
    const message = lineTextV2("Hi {user}", substitution, { quoteToken: "q1" });
    expect(message.quoteToken).toBe("q1");
    expect(message.substitution).not.toBe(substitution);
    expect(message.substitution).toStrictEqual(substitution);
  });

  it("requires a substitution for every placeholder", () => {
    expectInvalid(
      () => lineTextV2("Hi {user}"),
      'message.text uses {user} but substitution has no "user" entry'
    );
  });

  it("requires every substitution to be used", () => {
    expectInvalid(
      () => lineTextV2("Hi", { user: lineMention(USER_ID) }),
      "message.substitution.user is never used in the text"
    );
  });

  it("does not treat prototype keys as substitutions", () => {
    expectInvalid(
      () => lineTextV2("{constructor}"),
      'uses {constructor} but substitution has no "constructor" entry'
    );
  });

  it("accepts keys of 20 characters and rejects 21", () => {
    const ok = "k".repeat(20);
    expect(lineTextV2(`{${ok}}`, { [ok]: lineMentionAll() }).text).toBe(
      `{${ok}}`
    );

    const long = "k".repeat(21);
    expectInvalid(
      () => lineTextV2(`{${long}}`, { [long]: lineMentionAll() }),
      `has an invalid placeholder "{${long}}" at index 0`
    );
    expectInvalid(
      () =>
        lineTextV2("{a}", { a: lineMentionAll(), [long]: lineMentionAll() }),
      `message.substitution.${long} has an invalid key`
    );
  });

  it("only accepts letters, digits, and underscores in keys", () => {
    expect(lineTextV2("{user_1}", { user_1: lineMentionAll() }).text).toBe(
      "{user_1}"
    );
    expectInvalid(
      () => lineTextV2("{user-1}", { "user-1": lineMentionAll() }),
      'invalid placeholder "{user-1}"'
    );
    expectInvalid(() => lineTextV2("{}"), 'invalid placeholder "{}"');
  });

  it("requires braces to pair up", () => {
    expectInvalid(
      () => lineTextV2("a } b"),
      'message.text has an unmatched "}" at index 2'
    );
    expectInvalid(
      () => lineTextV2("a { b"),
      'message.text has an unmatched "{" at index 2'
    );
    expectInvalid(() => lineTextV2("{{a}"), 'unmatched "}" at index 3');
    expectInvalid(
      () => lineTextV2("{a}}", { a: lineMentionAll() }),
      'unmatched "}" at index 3'
    );
  });

  it("reads an escaped key as literal text", () => {
    const message = lineTextV2("{{user}} {user}", {
      user: lineMention(USER_ID),
    });
    expect(lineMessageFallbackText(message)).toBe("{user} @user");
  });

  it("accepts 100 substitutions by count and rejects 101", () => {
    const entries = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `k${index}`,
          lineMentionAll(),
        ])
      );
    // 100 entries pass the count check and then fail on the mention cap.
    expectInvalid(
      () => validateLineMessage(textV2("x", entries(100))),
      "message.substitution.k0 is never used"
    );
    expectInvalid(
      () => validateLineMessage(textV2("x", entries(101))),
      "message.substitution must hold at most 100 entries (got 101)"
    );
  });

  it("accepts 20 mentions and rejects 21, counting repeated keys", () => {
    const keys = (count: number) =>
      Array.from({ length: count }, (_, i) => `m${i}`);
    const build = (count: number) =>
      textV2(
        keys(count)
          .map((key) => `{${key}}`)
          .join(" "),
        Object.fromEntries(
          keys(count).map((key, index) => [key, mention(index)])
        )
      );
    expect(() => validateLineMessage(build(20))).not.toThrow();
    expectInvalid(
      () => validateLineMessage(build(21)),
      "message.text may hold at most 20 mentions (got 21)"
    );
    expectInvalid(
      () =>
        validateLineMessage(textV2("{a}".repeat(21), { a: lineMentionAll() })),
      "may hold at most 20 mentions (got 21)"
    );
  });

  it("accepts 20 LINE emoji and rejects 21", () => {
    expect(() =>
      validateLineMessage(textV2("{e}".repeat(20), { e: emoji }))
    ).not.toThrow();
    expectInvalid(
      () => validateLineMessage(textV2("{e}".repeat(21), { e: emoji })),
      "message.text may hold at most 20 LINE emoji (got 21)"
    );
  });

  it("checks substitution objects", () => {
    expectInvalid(
      () =>
        validateLineMessage(textV2("{a}", { a: { type: "sticker" } as never })),
      'message.substitution.a.type must be one of "emoji", "mention"'
    );
    expectInvalid(
      () =>
        validateLineMessage(
          textV2("{a}", {
            a: { mentionee: { type: "group" }, type: "mention" } as never,
          })
        ),
      'message.substitution.a.mentionee.type must be one of "all", "user"'
    );
    expectInvalid(
      () =>
        validateLineMessage({ substitution: [], text: "x", type: "textV2" }),
      "message.substitution must be an object"
    );
  });

  it("measures the 5000-character limit on the text as sent", () => {
    expect(() => validateLineMessage(textV2("a".repeat(5000)))).not.toThrow();
    expectInvalid(
      () => validateLineMessage(textV2("a".repeat(5001))),
      "message.text must be at most 5000 characters (got 5001)"
    );
  });
});

// ---------------------------------------------------------------------------
// Text message
// ---------------------------------------------------------------------------

describe("lineText", () => {
  it("builds a plain text message without mentions or emoji", () => {
    expect(lineText("Hello {world}")).toStrictEqual({
      text: "Hello {world}",
      type: "text",
    });
    expect(lineText("Hi", { emojis: [], mentions: [] })).toStrictEqual({
      text: "Hi",
      type: "text",
    });
  });

  it("sets quoteToken", () => {
    expect(
      lineText("Yes, you can.", { quoteToken: "yHAz4Ua2wx7" })
    ).toStrictEqual({
      quoteToken: "yHAz4Ua2wx7",
      text: "Yes, you can.",
      type: "text",
    });
  });

  it("rejects empty text and text over 5000 characters", () => {
    expectInvalid(() => lineText(""), "message.text must not be empty");
    expect(lineText("a".repeat(5000)).text).toHaveLength(5000);
    expectInvalid(
      () => lineText("a".repeat(5001)),
      "message.text must be at most 5000 characters (got 5001)"
    );
  });

  it("turns a mention span into a textV2 placeholder", () => {
    const text = "Hi @Alice, welcome";
    const message = lineText(text, {
      mentions: [{ index: text.indexOf("@Alice"), length: 6, userId: USER_ID }],
    });
    expect(message).toStrictEqual({
      substitution: {
        mention0: {
          mentionee: { type: "user", userId: USER_ID },
          type: "mention",
        },
      },
      text: "Hi {mention0}, welcome",
      type: "textV2",
    });
  });

  it("mentions everyone with all: true", () => {
    const message = lineText("@All meeting now", {
      mentions: [{ all: true, index: 0, length: 4 }],
    });
    expect(message).toMatchObject({
      substitution: {
        mention0: { mentionee: { type: "all" }, type: "mention" },
      },
      text: "{mention0} meeting now",
    });
  });

  it("replaces a $ with a LINE emoji by default", () => {
    const message = lineText("Hello $!", {
      emojis: [{ emojiId: "001", index: 6, productId: PRODUCT_ID }],
    });
    expect(message).toStrictEqual({
      substitution: {
        emoji0: { emojiId: "001", productId: PRODUCT_ID, type: "emoji" },
      },
      text: "Hello {emoji0}!",
      type: "textV2",
    });
  });

  it("combines a mention and an emoji and escapes the literal text", () => {
    const text = "Hi @Alice $ {ok}";
    const message = lineText(text, {
      emojis: [
        { emojiId: "002", index: text.indexOf("$"), productId: PRODUCT_ID },
      ],
      mentions: [{ index: 3, length: 6, userId: USER_ID }],
      quoteToken: "q",
    });
    expect(message).toStrictEqual({
      quoteToken: "q",
      substitution: {
        emoji0: { emojiId: "002", productId: PRODUCT_ID, type: "emoji" },
        mention0: {
          mentionee: { type: "user", userId: USER_ID },
          type: "mention",
        },
      },
      text: "Hi {mention0} {emoji0} {{ok}}",
      type: "textV2",
    });
    expect(lineMessageFallbackText(message)).toBe("Hi @user (emoji) {ok}");
  });

  it("numbers keys in text order, whatever order spans are given in", () => {
    const message = lineText("@B @A", {
      mentions: [
        { index: 3, length: 2, userId: "UA" },
        { index: 0, length: 2, userId: "UB" },
      ],
    });
    expect(message.text).toBe("{mention0} {mention1}");
    expect(message).toMatchObject({
      substitution: {
        mention0: { mentionee: { userId: "UB" } },
        mention1: { mentionee: { userId: "UA" } },
      },
    });
  });

  it("counts offsets in UTF-16 code units around surrogate pairs", () => {
    const text = "😀 @Alice";
    expect(text.indexOf("@Alice")).toBe(3);
    const message = lineText(text, {
      mentions: [{ index: 3, length: 6, userId: USER_ID }],
    });
    expect(message.text).toBe("😀 {mention0}");
  });

  it("replaces a Unicode emoji with a LINE emoji using length 2", () => {
    const message = lineText("Nice 😀!", {
      emojis: [{ emojiId: "001", index: 5, length: 2, productId: PRODUCT_ID }],
    });
    expect(message.text).toBe("Nice {emoji0}!");
  });

  it("rejects spans that split a surrogate pair", () => {
    expectInvalid(
      () =>
        lineText("Nice 😀!", {
          emojis: [{ emojiId: "001", index: 5, productId: PRODUCT_ID }],
        }),
      "emojis[0] splits a surrogate pair"
    );
    expectInvalid(
      () =>
        lineText("Nice 😀!", {
          emojis: [{ emojiId: "001", index: 6, productId: PRODUCT_ID }],
        }),
      "emojis[0] splits a surrogate pair"
    );
  });

  it("rejects overlapping spans of either kind", () => {
    expectInvalid(
      () =>
        lineText("@Alice $", {
          emojis: [{ emojiId: "001", index: 3, productId: PRODUCT_ID }],
          mentions: [{ index: 0, length: 6, userId: USER_ID }],
        }),
      "emojis[0] overlaps mentions[0]"
    );
    expectInvalid(
      () =>
        lineText("@Alice", {
          mentions: [
            { index: 0, length: 6, userId: USER_ID },
            { index: 0, length: 2, userId: "U2" },
          ],
        }),
      "overlaps mentions["
    );
  });

  it("accepts adjacent spans", () => {
    const message = lineText("$$", {
      emojis: [
        { emojiId: "001", index: 0, productId: PRODUCT_ID },
        { emojiId: "002", index: 1, productId: PRODUCT_ID },
      ],
    });
    expect(message.text).toBe("{emoji0}{emoji1}");
  });

  it("rejects out-of-range and malformed spans", () => {
    expectInvalid(
      () =>
        lineText("Hi", {
          mentions: [{ index: 1, length: 2, userId: USER_ID }],
        }),
      "mentions[0] runs past the end of the text (index 1 + length 2 > 2)"
    );
    expectInvalid(
      () =>
        lineText("Hi", {
          emojis: [{ emojiId: "1", index: 2, productId: PRODUCT_ID }],
        }),
      "emojis[0] runs past the end of the text"
    );
    expectInvalid(
      () =>
        lineText("Hi", {
          mentions: [{ index: -1, length: 1, userId: USER_ID }],
        }),
      "mentions[0].index must be 0 or more (got -1)"
    );
    expectInvalid(
      () =>
        lineText("Hi", {
          mentions: [{ index: 0.5, length: 1, userId: USER_ID }],
        }),
      "mentions[0].index must be an integer"
    );
    expectInvalid(
      () =>
        lineText("Hi", {
          mentions: [{ index: 0, length: 0, userId: USER_ID }],
        }),
      "mentions[0].length must be 1 or more (got 0)"
    );
    expectInvalid(
      () =>
        lineText("Hi", {
          mentions: [{ index: 0, userId: USER_ID } as never],
        }),
      "mentions[0].length must be an integer"
    );
  });

  it("requires exactly one mention target", () => {
    expectInvalid(
      () =>
        lineText("Hi", {
          mentions: [{ all: true, index: 0, length: 2, userId: USER_ID }],
        }),
      'mentions[0] must set exactly one of "userId" or "all: true"'
    );
    expectInvalid(
      () => lineText("Hi", { mentions: [{ index: 0, length: 2 }] }),
      'mentions[0] must set exactly one of "userId" or "all: true"'
    );
    expectInvalid(
      () => lineText("Hi", { mentions: [{ index: 0, length: 2, userId: "" }] }),
      "mentions[0].userId must not be empty"
    );
    expect(
      lineText("Hi", {
        mentions: [{ all: false, index: 0, length: 2, userId: "U" }],
      }).type
    ).toBe("textV2");
  });

  it("requires emoji IDs", () => {
    expectInvalid(
      () =>
        lineText("$", {
          emojis: [{ emojiId: "", index: 0, productId: PRODUCT_ID }],
        }),
      "emojis[0].emojiId must not be empty"
    );
  });

  it("accepts 20 mentions and 20 emoji, and rejects 21 of either", () => {
    const text = "x".repeat(21);
    const mentions = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        index,
        length: 1,
        userId: `U${index}`,
      }));
    const emojis = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        emojiId: "001",
        index,
        productId: PRODUCT_ID,
      }));
    expect(lineText(text, { mentions: mentions(20) }).type).toBe("textV2");
    expect(lineText(text, { emojis: emojis(20) }).type).toBe("textV2");
    expectInvalid(
      () => lineText(text, { mentions: mentions(21) }),
      "mentions must hold at most 20 items (got 21)"
    );
    expectInvalid(
      () => lineText(text, { emojis: emojis(21) }),
      "emojis must hold at most 20 items (got 21)"
    );
  });

  it("measures the 5000-character limit after encoding", () => {
    // Each `{` doubles when escaped and the placeholder adds 8 characters.
    const fits = `${"{".repeat(2496)}$`;
    const message = lineText(fits, {
      emojis: [{ emojiId: "001", index: 2496, productId: PRODUCT_ID }],
    });
    expect(message.text).toHaveLength(5000);

    const over = `${"{".repeat(2497)}$`;
    expect(over.length).toBeLessThan(5000);
    expectInvalid(
      () =>
        lineText(over, {
          emojis: [{ emojiId: "001", index: 2497, productId: PRODUCT_ID }],
        }),
      "message.text must be at most 5000 characters (got 5002)"
    );
  });
});

// ---------------------------------------------------------------------------
// Media, sticker, location, coupon
// ---------------------------------------------------------------------------

describe("lineSticker", () => {
  it("builds a sticker, optionally quoting", () => {
    expect(lineSticker("446", "1988")).toStrictEqual({
      packageId: "446",
      stickerId: "1988",
      type: "sticker",
    });
    expect(lineSticker("446", "1988", { quoteToken: "q" }).quoteToken).toBe(
      "q"
    );
  });

  it("rejects empty IDs", () => {
    expectInvalid(
      () => lineSticker("", "1988"),
      "message.packageId must not be empty"
    );
    expectInvalid(
      () => lineSticker("446", ""),
      "message.stickerId must not be empty"
    );
  });
});

describe("lineImage", () => {
  it("uses the original URL as the preview by default", () => {
    expect(lineImage(IMAGE_URL)).toStrictEqual({
      originalContentUrl: IMAGE_URL,
      previewImageUrl: IMAGE_URL,
      type: "image",
    });
    expect(lineImage(IMAGE_URL, PREVIEW_URL).previewImageUrl).toBe(PREVIEW_URL);
  });

  it("requires HTTPS URLs", () => {
    expectInvalid(
      () => lineImage("http://example.com/a.png"),
      "message.originalContentUrl must be an HTTPS URL"
    );
    expectInvalid(() => lineImage("not a url"), "must be an HTTPS URL");
    expectInvalid(
      () => lineImage(IMAGE_URL, "ftp://example.com/a.png"),
      "message.previewImageUrl must be an HTTPS URL"
    );
  });

  it("accepts URLs of 2000 characters and rejects 2001", () => {
    expect(lineImage(httpsUrl(2000)).originalContentUrl).toHaveLength(2000);
    expectInvalid(
      () => lineImage(httpsUrl(2001)),
      "message.originalContentUrl must be at most 2000 characters (got 2001)"
    );
  });
});

describe("lineVideo", () => {
  it("builds a video with an optional trackingId", () => {
    expect(lineVideo("https://example.com/v.mp4", PREVIEW_URL)).toStrictEqual({
      originalContentUrl: "https://example.com/v.mp4",
      previewImageUrl: PREVIEW_URL,
      type: "video",
    });
    expect(
      lineVideo("https://example.com/v.mp4", PREVIEW_URL, {
        trackingId: "track-1",
      }).trackingId
    ).toBe("track-1");
  });

  it("accepts the documented trackingId characters only", () => {
    const symbols = "Az09-.=,+*()%$&;:@{}!?<>[]";
    expect(
      lineVideo(IMAGE_URL, PREVIEW_URL, { trackingId: symbols }).trackingId
    ).toBe(symbols);
    for (const trackingId of ["has space", "under_score", "ไทย"]) {
      expectInvalid(
        () => lineVideo(IMAGE_URL, PREVIEW_URL, { trackingId }),
        "message.trackingId may only hold letters, digits"
      );
    }
  });

  it("accepts a trackingId of 100 characters and rejects 101", () => {
    expect(
      lineVideo(IMAGE_URL, PREVIEW_URL, { trackingId: "a".repeat(100) })
        .trackingId
    ).toHaveLength(100);
    expectInvalid(
      () => lineVideo(IMAGE_URL, PREVIEW_URL, { trackingId: "a".repeat(101) }),
      "message.trackingId must be at most 100 characters (got 101)"
    );
  });

  it("requires a preview image", () => {
    expectInvalid(
      () => lineVideo(IMAGE_URL, ""),
      "message.previewImageUrl must not be empty"
    );
  });
});

describe("lineAudio", () => {
  it("builds an audio message", () => {
    expect(lineAudio("https://example.com/a.m4a", 60_000)).toStrictEqual({
      duration: 60_000,
      originalContentUrl: "https://example.com/a.m4a",
      type: "audio",
    });
  });

  it("requires a whole, non-negative duration", () => {
    expect(lineAudio(IMAGE_URL, 0).duration).toBe(0);
    expectInvalid(
      () => lineAudio(IMAGE_URL, 1.5),
      "message.duration must be an integer"
    );
    expectInvalid(
      () => lineAudio(IMAGE_URL, -1),
      "message.duration must be 0 or more (got -1)"
    );
  });
});

describe("lineLocation", () => {
  const place = {
    address: "1-3 Kioicho, Chiyoda-ku, Tokyo",
    latitude: 35.678_6,
    longitude: 139.736_9,
    title: "LY Corporation",
  };

  it("builds a location message", () => {
    expect(lineLocation(place)).toStrictEqual({ ...place, type: "location" });
  });

  it("accepts a title and address of 100 characters and rejects 101", () => {
    expect(
      lineLocation({ ...place, title: "t".repeat(100) }).title
    ).toHaveLength(100);
    expectInvalid(
      () => lineLocation({ ...place, title: "t".repeat(101) }),
      "message.title must be at most 100 characters (got 101)"
    );
    expect(
      lineLocation({ ...place, address: "a".repeat(100) }).address
    ).toHaveLength(100);
    expectInvalid(
      () => lineLocation({ ...place, address: "a".repeat(101) }),
      "message.address must be at most 100 characters (got 101)"
    );
    expectInvalid(
      () => lineLocation({ ...place, title: "" }),
      "message.title must not be empty"
    );
  });

  it("requires coordinates on the globe", () => {
    expect(
      lineLocation({ ...place, latitude: -90, longitude: 180 }).latitude
    ).toBe(-90);
    expectInvalid(
      () => lineLocation({ ...place, latitude: 90.5 }),
      "message.latitude must be between -90 and 90 (got 90.5)"
    );
    expectInvalid(
      () => lineLocation({ ...place, longitude: -180.5 }),
      "message.longitude must be between -180 and 180 (got -180.5)"
    );
    expectInvalid(
      () => lineLocation({ ...place, latitude: Number.NaN }),
      "message.latitude must be a finite number"
    );
  });
});

describe("lineCoupon", () => {
  it("builds a coupon with an optional delivery tag", () => {
    expect(lineCoupon("COUPON_1")).toStrictEqual({
      couponId: "COUPON_1",
      type: "coupon",
    });
    expect(
      lineCoupon("COUPON_1", { deliveryTag: "spring_sale" }).deliveryTag
    ).toBe("spring_sale");
  });

  it("accepts a delivery tag of 30 characters and rejects 31 or odd characters", () => {
    expect(
      lineCoupon("C", { deliveryTag: "a".repeat(30) }).deliveryTag
    ).toHaveLength(30);
    expectInvalid(
      () => lineCoupon("C", { deliveryTag: "a".repeat(31) }),
      "message.deliveryTag must be at most 30 characters (got 31)"
    );
    expectInvalid(
      () => lineCoupon("C", { deliveryTag: "spring-sale" }),
      "message.deliveryTag may only hold letters, digits, and underscores"
    );
    expectInvalid(() => lineCoupon(""), "message.couponId must not be empty");
  });
});

// ---------------------------------------------------------------------------
// Flex
// ---------------------------------------------------------------------------

describe("lineFlex", () => {
  it("builds a Flex message", () => {
    const bubble = textBubble("Hello");
    expect(lineFlex("Hello", bubble)).toStrictEqual({
      altText: "Hello",
      contents: bubble,
      type: "flex",
    });
  });

  it("accepts altText of 1500 characters and rejects 1501 or none", () => {
    expect(lineFlex("a".repeat(1500), textBubble("x")).altText).toHaveLength(
      1500
    );
    expectInvalid(
      () => lineFlex("a".repeat(1501), textBubble("x")),
      "message.altText must be at most 1500 characters (got 1501)"
    );
    expectInvalid(
      () => lineFlex("", textBubble("x")),
      "message.altText must not be empty"
    );
  });

  it("requires a bubble or carousel container", () => {
    expectInvalid(
      () => lineFlex("x", { type: "box" } as never),
      'message.contents.type must be one of "bubble", "carousel"'
    );
    expectInvalid(
      () => lineFlex("x", null as never),
      "message.contents must be an object"
    );
  });

  it("accepts a bubble of exactly 30 KB and rejects one byte more", () => {
    expect(flexByteSize(bubbleOfBytes(30_720))).toBe(30_720);
    expect(lineFlex("x", bubbleOfBytes(30_720)).type).toBe("flex");
    expectInvalid(
      () => lineFlex("x", bubbleOfBytes(30_721)),
      "message.contents is 30721 bytes of JSON; a bubble may be at most 30720"
    );
  });

  it("accepts 12 bubbles in a carousel and rejects 13 or none", () => {
    const carouselOf = (count: number): LineFlexCarousel => ({
      contents: Array.from({ length: count }, () => textBubble("x")),
      type: "carousel",
    });
    expect(lineFlex("x", carouselOf(12)).type).toBe("flex");
    expectInvalid(
      () => lineFlex("x", carouselOf(13)),
      "message.contents.contents must hold at most 12 items (got 13)"
    );
    expectInvalid(
      () => lineFlex("x", carouselOf(0)),
      "message.contents.contents must not be empty"
    );
  });

  it("only accepts bubbles inside a carousel", () => {
    expectInvalid(
      () =>
        lineFlex("x", {
          contents: [textBubble("a"), { type: "carousel" } as never],
          type: "carousel",
        }),
      'message.contents.contents[1].type must be "bubble"'
    );
    expectInvalid(
      () => lineFlex("x", { contents: "nope", type: "carousel" } as never),
      "message.contents.contents must be an array"
    );
  });

  it("names the oversized bubble inside a carousel", () => {
    expectInvalid(
      () =>
        lineFlex("x", {
          contents: [textBubble("a"), bubbleOfBytes(30_721)],
          type: "carousel",
        }),
      "message.contents.contents[1] is 30721 bytes of JSON"
    );
  });

  it("accepts a carousel of exactly 50 KB and rejects one byte more", () => {
    expect(flexByteSize(carouselOfBytes(51_200))).toBe(51_200);
    expect(lineFlex("x", carouselOfBytes(51_200)).type).toBe("flex");
    expectInvalid(
      () => lineFlex("x", carouselOfBytes(51_201)),
      "message.contents is 51201 bytes of JSON; a carousel may be at most 51200"
    );
  });

  describe("actions inside Flex", () => {
    const button = (action: LineAction): LineFlexComponent => ({
      action,
      type: "button",
    });

    it("accepts button labels of 40 characters and rejects 41", () => {
      expect(
        lineFlex("x", bubbleWith(button(postbackAction("a".repeat(40), "d"))))
          .type
      ).toBe("flex");
      expectInvalid(
        () =>
          lineFlex(
            "x",
            bubbleWith(
              button({ data: "d", label: "a".repeat(41), type: "postback" })
            )
          ),
        "message.contents.body.contents[0].action.label must be at most 40 characters (got 41)"
      );
    });

    it("requires labels on buttons only", () => {
      expectInvalid(
        () =>
          lineFlex("x", bubbleWith(button({ data: "d", type: "postback" }))),
        "message.contents.body.contents[0].action.label is required in Flex buttons"
      );
      const tappable: LineFlexComponent = {
        action: { type: "uri", uri: "https://example.com" },
        text: "Open",
        type: "text",
      };
      expect(lineFlex("x", bubbleWith(tappable)).type).toBe("flex");
    });

    it("checks nested boxes, hero, footer, and bubble actions", () => {
      const deep = bubbleWith({
        contents: [
          {
            contents: [
              button({ label: "Go", text: "", type: "message" } as LineAction),
            ],
            layout: "vertical",
            type: "box",
          },
        ],
        layout: "vertical",
        type: "box",
      });
      expectInvalid(
        () => lineFlex("x", deep),
        "message.contents.body.contents[0].contents[0].contents[0].action.text must not be empty"
      );

      expectInvalid(
        () =>
          lineFlex("x", {
            ...textBubble("x"),
            hero: {
              action: { type: "uri", uri: "mailto:a@b.c" },
              type: "image",
              url: IMAGE_URL,
            },
          }),
        "message.contents.hero.action.uri must be an http, https, line, or tel URI"
      );
      expectInvalid(
        () =>
          lineFlex("x", {
            ...textBubble("x"),
            footer: {
              contents: [button(messageAction("Ok"))],
              layout: "vertical",
              type: "box",
            },
            action: richMenuSwitchAction("alias", "d"),
          }),
        'message.contents.action.type "richmenuswitch" actions only work in rich menus, not Flex Messages'
      );
    });

    it("rejects quick-reply-only actions", () => {
      expectInvalid(
        () => lineFlex("x", bubbleWith(button(cameraAction("Camera")))),
        'action.type "camera" actions only work in quick replies, not Flex buttons'
      );
    });

    it("checks a video component's alternative content", () => {
      const video: LineFlexComponent = {
        altContent: {
          action: { type: "uri", uri: "ftp://example.com" },
          type: "image",
          url: IMAGE_URL,
        },
        previewUrl: PREVIEW_URL,
        type: "video",
        url: "https://example.com/v.mp4",
      };
      expectInvalid(
        () => lineFlex("x", { hero: video, type: "bubble" }),
        "message.contents.hero.altContent.action.uri must be an http, https, line, or tel URI"
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Imagemap
// ---------------------------------------------------------------------------

describe("lineImagemap", () => {
  it("builds an imagemap with the 1040-pixel base width by default", () => {
    expect(lineImagemap(imagemapInput())).toStrictEqual({
      actions: [{ area: tapArea, linkUri: "https://example.com", type: "uri" }],
      altText: "Menu",
      baseSize: { height: 1040, width: 1040 },
      baseUrl: "https://example.com/imagemap",
      type: "imagemap",
    });
  });

  it("requires the 1040-pixel base width", () => {
    expect(
      lineImagemap(imagemapInput({ baseSize: { height: 700, width: 1040 } }))
        .type
    ).toBe("imagemap");
    expectInvalid(
      () =>
        lineImagemap(imagemapInput({ baseSize: { height: 700, width: 700 } })),
      "message.baseSize.width must be 1040"
    );
    expectInvalid(
      () => lineImagemap(imagemapInput({ baseSize: { height: 0 } })),
      "message.baseSize.height must be 1 or more (got 0)"
    );
  });

  it("checks the base URL and altText", () => {
    expectInvalid(
      () => lineImagemap(imagemapInput({ baseUrl: "http://example.com/map" })),
      "message.baseUrl must be an HTTPS URL"
    );
    expect(
      lineImagemap(imagemapInput({ altText: "a".repeat(1500) })).altText
    ).toHaveLength(1500);
    expectInvalid(
      () => lineImagemap(imagemapInput({ altText: "a".repeat(1501) })),
      "message.altText must be at most 1500 characters (got 1501)"
    );
  });

  it("accepts 50 actions and rejects 51", () => {
    const actions = (count: number): LineImagemapAction[] =>
      Array.from({ length: count }, () => ({
        area: tapArea,
        text: "hi",
        type: "message",
      }));
    expect(
      lineImagemap(imagemapInput({ actions: actions(50) })).actions
    ).toHaveLength(50);
    expectInvalid(
      () => lineImagemap(imagemapInput({ actions: actions(51) })),
      "message.actions must hold at most 50 items (got 51)"
    );
  });

  it("checks each action type's limits", () => {
    const withAction = (action: Record<string, unknown>) =>
      imagemapInput({
        actions: [{ area: tapArea, ...action } as LineImagemapAction],
      });

    expect(
      lineImagemap(withAction({ linkUri: linkUri(1000), type: "uri" })).type
    ).toBe("imagemap");
    expectInvalid(
      () => lineImagemap(withAction({ linkUri: linkUri(1001), type: "uri" })),
      "message.actions[0].linkUri must be at most 1000 characters (got 1001)"
    );
    expect(
      lineImagemap(withAction({ linkUri: "tel:+81312345678", type: "uri" }))
        .type
    ).toBe("imagemap");
    expectInvalid(
      () => lineImagemap(withAction({ linkUri: "mailto:a@b.c", type: "uri" })),
      "message.actions[0].linkUri must be an http, https, line, or tel URI"
    );
    expect(
      lineImagemap(withAction({ text: "t".repeat(400), type: "message" })).type
    ).toBe("imagemap");
    expectInvalid(
      () =>
        lineImagemap(withAction({ text: "t".repeat(401), type: "message" })),
      "message.actions[0].text must be at most 400 characters (got 401)"
    );
    expect(
      lineImagemap(
        withAction({ clipboardText: "c".repeat(1000), type: "clipboard" })
      ).type
    ).toBe("imagemap");
    expectInvalid(
      () =>
        lineImagemap(
          withAction({ clipboardText: "c".repeat(1001), type: "clipboard" })
        ),
      "message.actions[0].clipboardText must be at most 1000 characters (got 1001)"
    );
    expect(
      lineImagemap(
        withAction({ label: "l".repeat(100), text: "x", type: "message" })
      ).type
    ).toBe("imagemap");
    expectInvalid(
      () =>
        lineImagemap(
          withAction({ label: "l".repeat(101), text: "x", type: "message" })
        ),
      "message.actions[0].label must be at most 100 characters (got 101)"
    );
    expectInvalid(
      () => lineImagemap(withAction({ text: "x", type: "postback" })),
      'message.actions[0].type must be one of "clipboard", "message", "uri"'
    );
  });

  it("checks tappable areas", () => {
    const withArea = (area: Record<string, unknown>) =>
      imagemapInput({
        actions: [
          { area, text: "x", type: "message" } as unknown as LineImagemapAction,
        ],
      });
    expectInvalid(
      () => lineImagemap(withArea({ ...tapArea, x: -1 })),
      "message.actions[0].area.x must be 0 or more (got -1)"
    );
    expectInvalid(
      () => lineImagemap(withArea({ ...tapArea, width: 0 })),
      "message.actions[0].area.width must be 1 or more (got 0)"
    );
    expectInvalid(
      () => lineImagemap(withArea({ ...tapArea, height: 10.5 })),
      "message.actions[0].area.height must be an integer"
    );
  });

  it("checks the video and its external link", () => {
    const video = {
      area: tapArea,
      externalLink: { label: "See more", linkUri: "https://example.com" },
      originalContentUrl: "https://example.com/v.mp4",
      previewImageUrl: PREVIEW_URL,
    };
    expect(lineImagemap(imagemapInput({ video })).video).toStrictEqual(video);
    const { externalLink: _link, ...withoutLink } = video;
    expect(
      lineImagemap(imagemapInput({ video: withoutLink })).video
    ).toStrictEqual(withoutLink);
    expect(
      lineImagemap(
        imagemapInput({
          video: {
            ...video,
            externalLink: { ...video.externalLink, label: "l".repeat(30) },
          },
        })
      ).type
    ).toBe("imagemap");
    expectInvalid(
      () =>
        lineImagemap(
          imagemapInput({
            video: {
              ...video,
              externalLink: { ...video.externalLink, label: "l".repeat(31) },
            },
          })
        ),
      "message.video.externalLink.label must be at most 30 characters (got 31)"
    );
    expectInvalid(
      () =>
        lineImagemap(
          imagemapInput({ video: { ...video, area: undefined } as never })
        ),
      "message.video.area must be an object"
    );
    expectInvalid(
      () =>
        lineImagemap(
          imagemapInput({
            video: { ...video, originalContentUrl: "http://example.com/v.mp4" },
          })
        ),
      "message.video.originalContentUrl must be an HTTPS URL"
    );
  });
});

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

describe("lineTemplate", () => {
  it("builds a template message", () => {
    const template = buttons();
    expect(lineTemplate("Pick", template)).toStrictEqual({
      altText: "Pick",
      template,
      type: "template",
    });
  });

  it("accepts altText of 1500 characters and rejects 1501", () => {
    expect(lineTemplate("a".repeat(1500), buttons()).altText).toHaveLength(
      1500
    );
    expectInvalid(
      () => lineTemplate("a".repeat(1501), buttons()),
      "message.altText must be at most 1500 characters (got 1501)"
    );
  });

  it("rejects unknown template types", () => {
    expectInvalid(
      () => lineTemplate("x", { type: "list" } as never),
      'message.template.type must be one of "buttons", "carousel", "confirm", "image_carousel"'
    );
  });

  describe("buttons", () => {
    it("allows 160 characters of text without an image or title", () => {
      expect(lineTemplate("x", buttons({ text: "t".repeat(160) })).type).toBe(
        "template"
      );
      expectInvalid(
        () => lineTemplate("x", buttons({ text: "t".repeat(161) })),
        "message.template.text must be at most 160 characters (got 161)"
      );
    });

    it("allows 60 characters of text with an image or title", () => {
      expect(
        lineTemplate("x", buttons({ text: "t".repeat(60), title: "Menu" })).type
      ).toBe("template");
      expectInvalid(
        () =>
          lineTemplate("x", buttons({ text: "t".repeat(61), title: "Menu" })),
        "message.template.text must be at most 60 characters with an image or title (got 61)"
      );
      expectInvalid(
        () =>
          lineTemplate(
            "x",
            buttons({ text: "t".repeat(61), thumbnailImageUrl: IMAGE_URL })
          ),
        "message.template.text must be at most 60 characters with an image or title (got 61)"
      );
    });

    it("allows a title of 40 characters", () => {
      expect(lineTemplate("x", buttons({ title: "t".repeat(40) })).type).toBe(
        "template"
      );
      expectInvalid(
        () => lineTemplate("x", buttons({ title: "t".repeat(41) })),
        "message.template.title must be at most 40 characters (got 41)"
      );
    });

    it("checks the image options", () => {
      expectInvalid(
        () =>
          lineTemplate(
            "x",
            buttons({ thumbnailImageUrl: "http://example.com/a.png" })
          ),
        "message.template.thumbnailImageUrl must be an HTTPS URL"
      );
      expectInvalid(
        () => lineTemplate("x", buttons({ imageAspectRatio: "wide" })),
        'message.template.imageAspectRatio must be one of "rectangle", "square"'
      );
      expectInvalid(
        () => lineTemplate("x", buttons({ imageSize: "fill" })),
        'message.template.imageSize must be one of "contain", "cover"'
      );
    });

    it("accepts 4 actions and rejects 5", () => {
      const actions = (count: number) =>
        Array.from({ length: count }, (_, index) =>
          messageAction(`Option ${index}`)
        );
      expect(lineTemplate("x", buttons({ actions: actions(4) })).type).toBe(
        "template"
      );
      expectInvalid(
        () => lineTemplate("x", buttons({ actions: actions(5) })),
        "message.template.actions must hold at most 4 items (got 5)"
      );
    });

    it("requires action labels of at most 20 characters", () => {
      expect(
        lineTemplate("x", buttons({ actions: [messageAction("a".repeat(20))] }))
          .type
      ).toBe("template");
      expectInvalid(
        () =>
          lineTemplate(
            "x",
            buttons({ actions: [messageAction("a".repeat(21))] })
          ),
        "message.template.actions[0].label must be at most 20 characters in template messages (got 21)"
      );
      expectInvalid(
        () =>
          lineTemplate(
            "x",
            buttons({ actions: [{ text: "hi", type: "message" }] })
          ),
        "message.template.actions[0].label is required in template messages"
      );
    });

    it("lets defaultAction leave out its label", () => {
      const template = buttons({
        defaultAction: { type: "uri", uri: "https://example.com" },
      });
      expect(lineTemplate("x", template).type).toBe("template");
    });

    it("rejects quick-reply-only actions", () => {
      expectInvalid(
        () =>
          lineTemplate("x", buttons({ actions: [locationAction("Where")] })),
        'message.template.actions[0].type "location" actions only work in quick replies, not template messages'
      );
    });
  });

  describe("confirm", () => {
    const confirm = (
      overrides: Record<string, unknown> = {}
    ): LineTemplate => ({
      actions: [messageAction("Yes"), messageAction("No")],
      text: "Are you sure?",
      type: "confirm",
      ...overrides,
    });

    it("allows 240 characters of text", () => {
      expect(lineTemplate("x", confirm({ text: "t".repeat(240) })).type).toBe(
        "template"
      );
      expectInvalid(
        () => lineTemplate("x", confirm({ text: "t".repeat(241) })),
        "message.template.text must be at most 240 characters (got 241)"
      );
    });

    it("requires exactly two actions", () => {
      expectInvalid(
        () => lineTemplate("x", confirm({ actions: [messageAction("Yes")] })),
        "message.template.actions must hold exactly 2 actions (got 1)"
      );
      expectInvalid(
        () =>
          lineTemplate(
            "x",
            confirm({
              actions: [
                messageAction("A"),
                messageAction("B"),
                messageAction("C"),
              ],
            })
          ),
        "message.template.actions must hold exactly 2 actions (got 3)"
      );
      expectInvalid(
        () =>
          lineTemplate(
            "x",
            confirm({ actions: [messageAction("A"), { type: "message" }] })
          ),
        "message.template.actions[1].text must be a string"
      );
    });
  });

  describe("carousel", () => {
    it("accepts 10 columns and rejects 11 or none", () => {
      const columns = (count: number) =>
        Array.from({ length: count }, () => column());
      expect(lineTemplate("x", carousel(columns(10))).type).toBe("template");
      expectInvalid(
        () => lineTemplate("x", carousel(columns(11))),
        "message.template.columns must hold at most 10 items (got 11)"
      );
      expectInvalid(
        () => lineTemplate("x", carousel([])),
        "message.template.columns must not be empty"
      );
    });

    it("allows 120 characters of column text, or 60 with an image or title", () => {
      expect(
        lineTemplate("x", carousel([column({ text: "t".repeat(120) })])).type
      ).toBe("template");
      expectInvalid(
        () => lineTemplate("x", carousel([column({ text: "t".repeat(121) })])),
        "message.template.columns[0].text must be at most 120 characters (got 121)"
      );
      expect(
        lineTemplate(
          "x",
          carousel([
            column({ text: "t".repeat(60), thumbnailImageUrl: IMAGE_URL }),
          ])
        ).type
      ).toBe("template");
      expectInvalid(
        () =>
          lineTemplate(
            "x",
            carousel([
              column({ text: "t".repeat(61), thumbnailImageUrl: IMAGE_URL }),
            ])
          ),
        "message.template.columns[0].text must be at most 60 characters with an image or title (got 61)"
      );
    });

    it("accepts 3 actions per column and rejects 4", () => {
      const actions = (count: number) =>
        Array.from({ length: count }, (_, index) =>
          postbackAction(`Option ${index}`, `o=${index}`)
        );
      expect(
        lineTemplate("x", carousel([column({ actions: actions(3) })])).type
      ).toBe("template");
      expectInvalid(
        () => lineTemplate("x", carousel([column({ actions: actions(4) })])),
        "message.template.columns[0].actions must hold at most 3 items (got 4)"
      );
    });

    it("requires every column to match the first", () => {
      expectInvalid(
        () =>
          lineTemplate(
            "x",
            carousel([
              column({ actions: [messageAction("A"), messageAction("B")] }),
              column({ actions: [messageAction("A")] }),
            ])
          ),
        "message.template.columns[1].actions must hold 2 actions like columns[0] (got 1)"
      );
      expectInvalid(
        () =>
          lineTemplate(
            "x",
            carousel([column({ thumbnailImageUrl: IMAGE_URL }), column()])
          ),
        "message.template.columns[1].thumbnailImageUrl must be set like columns[0]"
      );
      expectInvalid(
        () =>
          lineTemplate("x", carousel([column(), column({ title: "Title" })])),
        "message.template.columns[1].title must be left out like columns[0]"
      );
    });
  });

  describe("image_carousel", () => {
    const imageColumn = (action: LineAction) => ({
      action,
      imageUrl: IMAGE_URL,
    });

    it("allows labels of up to 12 characters, or none", () => {
      const template = (action: LineAction): LineTemplate => ({
        columns: [imageColumn(action)],
        type: "image_carousel",
      });
      expect(
        lineTemplate("x", template(messageAction("a".repeat(12)))).type
      ).toBe("template");
      expect(
        lineTemplate("x", template({ type: "uri", uri: "https://example.com" }))
          .type
      ).toBe("template");
      expectInvalid(
        () => lineTemplate("x", template(messageAction("a".repeat(13)))),
        "message.template.columns[0].action.label must be at most 12 characters in image carousel templates (got 13)"
      );
    });

    it("accepts 10 columns and rejects 11", () => {
      const template = (count: number): LineTemplate => ({
        columns: Array.from({ length: count }, () =>
          imageColumn(messageAction("Go"))
        ),
        type: "image_carousel",
      });
      expect(lineTemplate("x", template(10)).type).toBe("template");
      expectInvalid(
        () => lineTemplate("x", template(11)),
        "message.template.columns must hold at most 10 items (got 11)"
      );
    });

    it("requires HTTPS images and an action", () => {
      expectInvalid(
        () =>
          lineTemplate("x", {
            columns: [
              {
                action: messageAction("Go"),
                imageUrl: "http://example.com/a.png",
              },
            ],
            type: "image_carousel",
          }),
        "message.template.columns[0].imageUrl must be an HTTPS URL"
      );
      expectInvalid(
        () =>
          lineTemplate("x", {
            columns: [{ imageUrl: IMAGE_URL }],
            type: "image_carousel",
          }),
        "message.template.columns[0].action must be an object"
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

describe("action helpers", () => {
  describe("postbackAction", () => {
    it("builds a postback action", () => {
      expect(postbackAction("Buy", "action=buy&id=1")).toStrictEqual({
        data: "action=buy&id=1",
        label: "Buy",
        type: "postback",
      });
      expect(
        postbackAction("Reply", "r", {
          displayText: "Reply",
          fillInText: "Hello",
          inputOption: "openKeyboard",
        })
      ).toStrictEqual({
        data: "r",
        displayText: "Reply",
        fillInText: "Hello",
        inputOption: "openKeyboard",
        label: "Reply",
        type: "postback",
      });
    });

    it("accepts data of 300 characters, including none, and rejects 301", () => {
      expect(postbackAction("x", "").data).toBe("");
      expect(postbackAction("x", "d".repeat(300)).data).toHaveLength(300);
      expectInvalid(
        () => postbackAction("x", "d".repeat(301)),
        "action.data must be at most 300 characters (got 301)"
      );
    });

    it("limits displayText and fillInText to 300 characters", () => {
      expect(
        postbackAction("x", "d", { displayText: "t".repeat(300) }).displayText
      ).toHaveLength(300);
      expectInvalid(
        () => postbackAction("x", "d", { displayText: "t".repeat(301) }),
        "action.displayText must be at most 300 characters (got 301)"
      );
      expectInvalid(
        () => postbackAction("x", "d", { fillInText: "t".repeat(301) }),
        "action.fillInText must be at most 300 characters (got 301)"
      );
    });

    it("rejects unknown inputOption values", () => {
      expectInvalid(
        () => postbackAction("x", "d", { inputOption: "openCamera" as never }),
        'action.inputOption must be one of "closeRichMenu", "openKeyboard", "openRichMenu", "openVoice"'
      );
    });

    it("rejects displayText together with the deprecated text", () => {
      expectInvalid(
        () =>
          quickReplyItem({
            data: "d",
            displayText: "a",
            label: "x",
            text: "b",
            type: "postback",
          } as LineAction),
        'quickReplyItem.action.text cannot be set together with "displayText"'
      );
    });

    it("accepts labels of 40 characters and rejects 41 or none", () => {
      expect(postbackAction("a".repeat(40), "d").label).toHaveLength(40);
      expectInvalid(
        () => postbackAction("a".repeat(41), "d"),
        "action.label must be at most 40 characters (got 41)"
      );
      expectInvalid(
        () => postbackAction("", "d"),
        "action.label must not be empty"
      );
    });
  });

  describe("messageAction", () => {
    it("sends the label by default", () => {
      expect(messageAction("Yes")).toStrictEqual({
        label: "Yes",
        text: "Yes",
        type: "message",
      });
      expect(messageAction("Yes", "I agree").text).toBe("I agree");
    });

    it("accepts text of 300 characters and rejects 301 or none", () => {
      expect(messageAction("x", "t".repeat(300)).text).toHaveLength(300);
      expectInvalid(
        () => messageAction("x", "t".repeat(301)),
        "action.text must be at most 300 characters (got 301)"
      );
      expectInvalid(
        () => messageAction("x", ""),
        "action.text must not be empty"
      );
    });
  });

  describe("uriAction", () => {
    it("accepts http, https, line, and tel URIs", () => {
      for (const uri of [
        "https://example.com",
        "http://example.com",
        "line://ti/p/@linedevelopers",
        "tel:+81312345678",
      ]) {
        expect(uriAction("Open", uri).uri).toBe(uri);
      }
    });

    it("rejects other schemes and relative URIs", () => {
      expectInvalid(
        () => uriAction("Mail", "mailto:a@b.c"),
        "action.uri must be an http, https, line, or tel URI"
      );
      expectInvalid(
        () => uriAction("Open", "/relative"),
        "action.uri must be an http, https, line, or tel URI"
      );
    });

    it("accepts URIs of 1000 characters and rejects 1001", () => {
      expect(uriAction("Open", linkUri(1000)).uri).toHaveLength(1000);
      expectInvalid(
        () => uriAction("Open", linkUri(1001)),
        "action.uri must be at most 1000 characters (got 1001)"
      );
    });

    it("sets a desktop URI", () => {
      expect(
        uriAction("Open", "https://m.example.com", {
          desktopUri: "https://example.com",
        })
      ).toStrictEqual({
        altUri: { desktop: "https://example.com" },
        label: "Open",
        type: "uri",
        uri: "https://m.example.com",
      });
      expectInvalid(
        () =>
          uriAction("Open", "https://example.com", {
            desktopUri: linkUri(1001),
          }),
        "action.altUri.desktop must be at most 1000 characters (got 1001)"
      );
    });
  });

  describe("datetimePickerAction", () => {
    it("builds a picker with optional bounds", () => {
      expect(
        datetimePickerAction("Pick", "pick=1", "datetime", {
          initial: "2017-12-25t00:00",
          max: "2018-01-24T23:59",
          min: "2017-12-25T00:00",
        })
      ).toStrictEqual({
        data: "pick=1",
        initial: "2017-12-25t00:00",
        label: "Pick",
        max: "2018-01-24T23:59",
        min: "2017-12-25T00:00",
        mode: "datetime",
        type: "datetimepicker",
      });
    });

    it("checks values against the mode's format", () => {
      expect(
        datetimePickerAction("d", "", "date", { initial: "2024-02-29" }).initial
      ).toBe("2024-02-29");
      expect(
        datetimePickerAction("t", "", "time", { initial: "23:59" }).initial
      ).toBe("23:59");
      expectInvalid(
        () => datetimePickerAction("d", "", "date", { initial: "2023-02-29" }),
        "action.initial must be a date value like 2017-06-18"
      );
      expectInvalid(
        () => datetimePickerAction("d", "", "date", { initial: "2023-13-01" }),
        "action.initial must be a date value"
      );
      expectInvalid(
        () => datetimePickerAction("d", "", "date", { initial: "18/06/2017" }),
        "action.initial must be a date value"
      );
      expectInvalid(
        () => datetimePickerAction("t", "", "time", { initial: "24:00" }),
        "action.initial must be a time value like 06:15"
      );
      expectInvalid(
        () =>
          datetimePickerAction("dt", "", "datetime", {
            initial: "2017-06-18 06:15",
          }),
        "action.initial must be a datetime value like 2017-06-18T06:15"
      );
      expectInvalid(
        () =>
          datetimePickerAction("dt", "", "datetime", { initial: "2017-06-18" }),
        "action.initial must be a datetime value"
      );
    });

    it("keeps values between 1900 and 2100", () => {
      expect(
        datetimePickerAction("d", "", "date", { min: "1900-01-01" }).min
      ).toBe("1900-01-01");
      expectInvalid(
        () => datetimePickerAction("d", "", "date", { min: "1899-12-31" }),
        "action.min must be between 1900-01-01 and 2100-12-31"
      );
      expectInvalid(
        () =>
          datetimePickerAction("dt", "", "datetime", {
            max: "2101-01-01T00:00",
          }),
        "action.max must be between 1900-01-01T00:00 and 2100-12-31T23:59"
      );
    });

    it("requires max to be later than min", () => {
      expectInvalid(
        () =>
          datetimePickerAction("d", "", "date", {
            max: "2020-01-01",
            min: "2020-01-02",
          }),
        "action.max must be later than min (2020-01-02)"
      );
      expectInvalid(
        () =>
          datetimePickerAction("t", "", "time", { max: "10:00", min: "10:00" }),
        "action.max must be later than min (10:00)"
      );
      expectInvalid(
        () =>
          datetimePickerAction("dt", "", "datetime", {
            max: "2020-01-01t10:00",
            min: "2020-01-01T10:00",
          }),
        "action.max must be later than min"
      );
    });

    it("checks the mode and data", () => {
      expectInvalid(
        () => datetimePickerAction("d", "", "week" as never),
        'action.mode must be one of "date", "datetime", "time"'
      );
      expectInvalid(
        () => datetimePickerAction("d", "d".repeat(301), "date"),
        "action.data must be at most 300 characters (got 301)"
      );
    });
  });

  describe("camera, camera roll, and location", () => {
    it("builds each action", () => {
      expect(cameraAction("Camera")).toStrictEqual({
        label: "Camera",
        type: "camera",
      });
      expect(cameraRollAction("Photos")).toStrictEqual({
        label: "Photos",
        type: "cameraRoll",
      });
      expect(locationAction("Where")).toStrictEqual({
        label: "Where",
        type: "location",
      });
    });

    it("requires a label of at most 20 characters", () => {
      expect(cameraAction("a".repeat(20)).label).toHaveLength(20);
      expectInvalid(
        () => cameraAction("a".repeat(21)),
        "action.label must be at most 20 characters (got 21)"
      );
      expectInvalid(() => locationAction(""), "action.label must not be empty");
      expectInvalid(
        () => quickReplyItem({ type: "cameraRoll" } as LineAction),
        "quickReplyItem.action.label must be a string"
      );
    });
  });

  describe("clipboardAction", () => {
    it("builds a clipboard action", () => {
      expect(clipboardAction("Copy", "PROMO2026")).toStrictEqual({
        clipboardText: "PROMO2026",
        label: "Copy",
        type: "clipboard",
      });
    });

    it("accepts 1 to 1000 characters", () => {
      expect(
        clipboardAction("Copy", "c".repeat(1000)).clipboardText
      ).toHaveLength(1000);
      expectInvalid(
        () => clipboardAction("Copy", "c".repeat(1001)),
        "action.clipboardText must be at most 1000 characters (got 1001)"
      );
      expectInvalid(
        () => clipboardAction("Copy", ""),
        "action.clipboardText must not be empty"
      );
    });
  });

  describe("richMenuSwitchAction", () => {
    it("builds a rich menu switch action", () => {
      expect(richMenuSwitchAction("richmenu-alias-b", "tab=b")).toStrictEqual({
        data: "tab=b",
        richMenuAliasId: "richmenu-alias-b",
        type: "richmenuswitch",
      });
      expect(richMenuSwitchAction("alias", "d", "Tab B").label).toBe("Tab B");
    });

    it("limits the alias to 32 characters, data to 300, and the label to 20", () => {
      expect(
        richMenuSwitchAction("a".repeat(32), "d").richMenuAliasId
      ).toHaveLength(32);
      expectInvalid(
        () => richMenuSwitchAction("a".repeat(33), "d"),
        "action.richMenuAliasId must be at most 32 characters (got 33)"
      );
      expectInvalid(
        () => richMenuSwitchAction("alias", "d".repeat(301)),
        "action.data must be at most 300 characters (got 301)"
      );
      expectInvalid(
        () => richMenuSwitchAction("alias", "d", "l".repeat(21)),
        "action.label must be at most 20 characters (got 21)"
      );
    });
  });

  it("rejects unknown action types", () => {
    expectInvalid(
      () => quickReplyItem({ label: "x", type: "share" } as never),
      'quickReplyItem.action.type must be one of "clipboard", "datetimepicker", "message", "postback", "uri", "camera", "cameraRoll", "location", "richmenuswitch"'
    );
  });
});

// ---------------------------------------------------------------------------
// Quick replies and sender
// ---------------------------------------------------------------------------

describe("quick replies", () => {
  it("exports LINE's limits", () => {
    expect(QUICK_REPLY_ITEM_LIMIT).toBe(13);
    expect(QUICK_REPLY_LABEL_LIMIT).toBe(20);
  });

  it("builds a button, with an optional icon", () => {
    expect(quickReplyItem(messageAction("Yes"))).toStrictEqual({
      action: { label: "Yes", text: "Yes", type: "message" },
      type: "action",
    });
    expect(quickReplyItem(cameraAction("Camera"), IMAGE_URL).imageUrl).toBe(
      IMAGE_URL
    );
  });

  it("accepts every action LINE allows in quick replies", () => {
    for (const action of [
      postbackAction("Buy", "buy"),
      messageAction("Yes"),
      uriAction("Open", "https://example.com"),
      datetimePickerAction("When", "when", "date"),
      cameraAction("Camera"),
      cameraRollAction("Photos"),
      locationAction("Where"),
      clipboardAction("Copy", "code"),
    ]) {
      expect(quickReplyItem(action).action).toEqual(action);
    }
  });

  it("rejects rich menu switch actions", () => {
    expectInvalid(
      () => quickReplyItem(richMenuSwitchAction("alias", "d", "Tab")),
      'quickReplyItem.action.type "richmenuswitch" actions only work in rich menus, not quick replies'
    );
  });

  it("requires a label of at most 20 characters", () => {
    expect(
      quickReplyItem(messageAction("a".repeat(20))).action.label
    ).toHaveLength(20);
    expectInvalid(
      () => quickReplyItem(messageAction("a".repeat(21))),
      "quickReplyItem.action.label must be at most 20 characters in quick replies (got 21)"
    );
    expectInvalid(
      () => quickReplyItem({ data: "d", type: "postback" }),
      "quickReplyItem.action.label is required in quick replies"
    );
  });

  it("requires an HTTPS icon of at most 2000 characters", () => {
    expectInvalid(
      () => quickReplyItem(messageAction("Yes"), "http://example.com/i.png"),
      "quickReplyItem.imageUrl must be an HTTPS URL"
    );
    expectInvalid(
      () => quickReplyItem(messageAction("Yes"), httpsUrl(2001)),
      "quickReplyItem.imageUrl must be at most 2000 characters (got 2001)"
    );
  });

  describe("withQuickReplies", () => {
    it("wraps bare actions and keeps buttons", () => {
      const button = quickReplyItem(cameraAction("Camera"), IMAGE_URL);
      const message = withQuickReplies(lineText("Pick"), [
        messageAction("Yes"),
        button,
      ]);
      expect(message.quickReply).toStrictEqual({
        items: [
          {
            action: { label: "Yes", text: "Yes", type: "message" },
            type: "action",
          },
          button,
        ],
      });
    });

    it("returns a copy and leaves the input alone", () => {
      const original = lineText("Pick");
      const message = withQuickReplies(original, [messageAction("Yes")]);
      expect(message).not.toBe(original);
      expect(original.quickReply).toBeUndefined();
      expect(message.text).toBe("Pick");
    });

    it("replaces existing quick replies, and an empty list removes them", () => {
      const first = withQuickReplies(lineText("Pick"), [messageAction("A")]);
      const second = withQuickReplies(first, [messageAction("B")]);
      expect(second.quickReply?.items.map((item) => item.action.label)).toEqual(
        ["B"]
      );
      const cleared = withQuickReplies(second, []);
      expect(cleared).toStrictEqual({ text: "Pick", type: "text" });
    });

    it("accepts 13 buttons and rejects 14", () => {
      const actions = (count: number) =>
        Array.from({ length: count }, (_, index) =>
          messageAction(`Option ${index}`)
        );
      expect(
        withQuickReplies(lineText("Pick"), actions(13)).quickReply?.items
      ).toHaveLength(13);
      expectInvalid(
        () => withQuickReplies(lineText("Pick"), actions(14)),
        "quickReply.items must hold at most 13 items (got 14)"
      );
    });

    it("names the offending button", () => {
      expectInvalid(
        () =>
          withQuickReplies(lineText("Pick"), [
            messageAction("Fine"),
            messageAction("This label is far too long"),
          ]),
        "quickReply.items[1].action.label must be at most 20 characters in quick replies (got 26)"
      );
    });
  });
});

describe("withSender", () => {
  it("returns a copy with the sender", () => {
    const original = lineSticker("446", "1988");
    const sender = { iconUrl: IMAGE_URL, name: "Cony" };
    const message = withSender(original, sender);
    expect(message).toStrictEqual({ ...original, sender });
    expect(message.sender).not.toBe(sender);
    expect(original.sender).toBeUndefined();
  });

  it("accepts a name of 20 characters and rejects 21", () => {
    expect(
      withSender(lineText("Hi"), { name: "n".repeat(20) }).sender?.name
    ).toHaveLength(20);
    expectInvalid(
      () => withSender(lineText("Hi"), { name: "n".repeat(21) }),
      "sender.name must be at most 20 characters (got 21)"
    );
  });

  it("requires an HTTPS icon of at most 2000 characters", () => {
    expectInvalid(
      () => withSender(lineText("Hi"), { iconUrl: "http://example.com/i.png" }),
      "sender.iconUrl must be an HTTPS URL"
    );
    expect(
      withSender(lineText("Hi"), { iconUrl: httpsUrl(2000) }).sender?.iconUrl
    ).toHaveLength(2000);
    expectInvalid(
      () => withSender(lineText("Hi"), { iconUrl: httpsUrl(2001) }),
      "sender.iconUrl must be at most 2000 characters (got 2001)"
    );
  });
});

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

describe("validateLineMessage", () => {
  it("accepts every builder's output", () => {
    const messages: LineOutboundMessage[] = [
      lineText("Hi"),
      lineText("Hi @A", {
        mentions: [{ index: 3, length: 2, userId: USER_ID }],
      }),
      lineSticker("446", "1988"),
      lineImage(IMAGE_URL),
      lineVideo(IMAGE_URL, PREVIEW_URL),
      lineAudio(IMAGE_URL, 1000),
      lineLocation({ address: "a", latitude: 0, longitude: 0, title: "t" }),
      lineFlex("x", textBubble("x")),
      lineImagemap(imagemapInput()),
      lineTemplate("x", buttons()),
      lineCoupon("C"),
    ];
    expect(() => validateLineMessages(messages)).not.toThrow();
  });

  it("names the property path of the failure", () => {
    const messages = [
      lineText("one"),
      lineText("two"),
      {
        quickReply: {
          items: [
            {
              action: { label: "x".repeat(21), text: "x", type: "message" },
              type: "action",
            },
          ],
        },
        text: "three",
        type: "text",
      },
    ];
    expectInvalid(
      () => validateLineMessages(messages),
      "messages[2].quickReply.items[0].action.label must be at most 20 characters in quick replies (got 21)"
    );
  });

  it("uses the given path", () => {
    expectInvalid(
      () =>
        validateLineMessage({ text: "", type: "text" }, "reply.messages[0]"),
      "reply.messages[0].text must not be empty"
    );
  });

  it("rejects non-objects and unknown types", () => {
    expectInvalid(() => validateLineMessage(null), "message must be an object");
    expectInvalid(() => validateLineMessage([]), "message must be an object");
    expectInvalid(
      () => validateLineMessage({ type: "file" }),
      'message.type must be one of "audio", "coupon", "flex", "image", "imagemap", "location", "sticker", "template", "text", "textV2", "video"'
    );
    expectInvalid(
      () => validateLineMessage({ text: "hi" }),
      "message.type must be one of"
    );
  });

  it("accepts quoteToken on text, textV2, and sticker only", () => {
    expect(() =>
      validateLineMessage({ quoteToken: "q", text: "hi", type: "text" })
    ).not.toThrow();
    expect(() =>
      validateLineMessage({ quoteToken: "q", text: "hi", type: "textV2" })
    ).not.toThrow();
    expectInvalid(
      () => validateLineMessage({ ...lineImage(IMAGE_URL), quoteToken: "q" }),
      "message.quoteToken is only accepted on text, textV2, and sticker messages"
    );
    expectInvalid(
      () => validateLineMessage({ quoteToken: "", text: "hi", type: "text" }),
      "message.quoteToken must not be empty"
    );
  });

  it("checks quick reply and sender structure on any message", () => {
    expectInvalid(
      () =>
        validateLineMessage({
          ...lineSticker("1", "2"),
          quickReply: { items: "x" },
        }),
      "message.quickReply.items must be an array"
    );
    expectInvalid(
      () =>
        validateLineMessage({
          ...lineSticker("1", "2"),
          quickReply: {
            items: [{ action: messageAction("Yes"), type: "button" }],
          },
        }),
      'message.quickReply.items[0].type must be "action"'
    );
    expectInvalid(
      () =>
        validateLineMessage({
          ...lineFlex("x", textBubble("x")),
          sender: "Cony",
        }),
      "message.sender must be an object"
    );
  });

  describe("legacy text emojis", () => {
    const withEmojis = (text: string, indexes: number[]) => ({
      emojis: indexes.map((index) => ({
        emojiId: "001",
        index,
        productId: PRODUCT_ID,
      })),
      text,
      type: "text",
    });

    it("accepts the documented example", () => {
      expect(() =>
        validateLineMessage(withEmojis("$ LINE emoji $", [0, 13]))
      ).not.toThrow();
    });

    it("requires each index to point at a $", () => {
      expectInvalid(
        () => validateLineMessage(withEmojis("$ LINE emoji $", [1])),
        'message.emojis[0].index must point at a "$" in the text (index 1 is " ")'
      );
      expectInvalid(
        () => validateLineMessage(withEmojis("$", [5])),
        "(index 5 is past the end of the text)"
      );
      expectInvalid(
        () => validateLineMessage(withEmojis("$$", [0, 0])),
        "message.emojis[1].index repeats index 0"
      );
    });

    it("accepts 20 emoji and rejects 21", () => {
      const indexes = (count: number) =>
        Array.from({ length: count }, (_, index) => index);
      expect(() =>
        validateLineMessage(withEmojis("$".repeat(21), indexes(20)))
      ).not.toThrow();
      expectInvalid(
        () => validateLineMessage(withEmojis("$".repeat(21), indexes(21))),
        "message.emojis must hold at most 20 items (got 21)"
      );
    });
  });
});

describe("validateLineMessages", () => {
  it("requires a non-empty array but no upper bound", () => {
    expectInvalid(() => validateLineMessages("x"), "messages must be an array");
    expectInvalid(() => validateLineMessages([]), "messages must not be empty");
    const many = Array.from({ length: 12 }, (_, index) => lineText(`${index}`));
    expect(() => validateLineMessages(many)).not.toThrow();
  });

  it("uses the given path for items", () => {
    expectInvalid(
      () => validateLineMessages([lineText("ok"), { type: "text" }], "batch"),
      "batch[1].text must be a string"
    );
  });
});

// ---------------------------------------------------------------------------
// URL encoding
// ---------------------------------------------------------------------------

describe("URL encoding", () => {
  /** Thai for "picture": six characters, 54 characters once encoded. */
  const THAI = "รูปภาพ";
  const THAI_ENCODED = encodeURIComponent(THAI);
  const RAW_IMAGE = `https://cdn.example.com/${THAI}/my photo.png`;
  const ENCODED_IMAGE = `https://cdn.example.com/${THAI_ENCODED}/my%20photo.png`;
  const RAW_PREVIEW = `https://cdn.example.com/${THAI}/preview.png`;
  const ENCODED_PREVIEW = `https://cdn.example.com/${THAI_ENCODED}/preview.png`;

  /** 628 characters raw, 5428 once percent-encoded. */
  const LONG_THAI_URL = `https://cdn.example.com/${"ก".repeat(600)}.png`;

  /** An HTTPS URL of Thai characters exactly `length` characters long once encoded. */
  function thaiUrlEncodedTo(length: number): string {
    const base = "https://example.com/";
    const thai = Math.floor((length - base.length) / 9);
    return `${base}${"ก".repeat(thai)}${"a".repeat(length - base.length - thai * 9)}`;
  }

  it("has fixtures that only fit raw", () => {
    expect(LONG_THAI_URL).toHaveLength(628);
    expect(new URL(LONG_THAI_URL).href).toHaveLength(5428);
    expect(new URL(thaiUrlEncodedTo(2000)).href).toHaveLength(2000);
    expect(new URL(RAW_IMAGE).href).toBe(ENCODED_IMAGE);
  });

  describe("builders", () => {
    it("percent-encode media URLs", () => {
      expect(lineImage(RAW_IMAGE)).toStrictEqual({
        originalContentUrl: ENCODED_IMAGE,
        previewImageUrl: ENCODED_IMAGE,
        type: "image",
      });
      expect(lineImage(RAW_IMAGE, RAW_PREVIEW).previewImageUrl).toBe(
        ENCODED_PREVIEW
      );
      expect(
        lineVideo(RAW_IMAGE.replace(".png", ".mp4"), RAW_PREVIEW)
      ).toStrictEqual({
        originalContentUrl: ENCODED_IMAGE.replace(".png", ".mp4"),
        previewImageUrl: ENCODED_PREVIEW,
        type: "video",
      });
      expect(lineAudio(RAW_IMAGE.replace(".png", ".m4a"), 1000)).toStrictEqual({
        duration: 1000,
        originalContentUrl: ENCODED_IMAGE.replace(".png", ".m4a"),
        type: "audio",
      });
    });

    it("leave already-encoded and plain URLs as they are", () => {
      expect(lineImage(ENCODED_IMAGE).originalContentUrl).toBe(ENCODED_IMAGE);
      expect(lineImage(IMAGE_URL).originalContentUrl).toBe(IMAGE_URL);
      // A bare origin gains no trailing slash.
      expect(uriAction("Open", "https://example.com").uri).toBe(
        "https://example.com"
      );
      expect(uriAction("Open", "https://example.com/").uri).toBe(
        "https://example.com/"
      );
    });

    it("punycode internationalized hosts", () => {
      expect(lineImage("https://ตัวอย่าง.ไทย/a.png").originalContentUrl).toBe(
        "https://xn--72c1a1bt4awk9o.xn--o3cw4h/a.png"
      );
    });

    it("apply the 2000-character limit to the encoded URL", () => {
      expect(lineImage(thaiUrlEncodedTo(2000)).originalContentUrl).toHaveLength(
        2000
      );
      expectInvalid(
        () => lineImage(thaiUrlEncodedTo(2001)),
        "message.originalContentUrl must be at most 2000 characters once percent-encoded (got 2001)"
      );
      // Fits raw, far too long once encoded.
      expectInvalid(
        () => lineImage(LONG_THAI_URL),
        "message.originalContentUrl must be at most 2000 characters once percent-encoded (got 5428)"
      );
      expectInvalid(
        () => lineAudio(LONG_THAI_URL, 1000),
        "once percent-encoded (got 5428)"
      );
    });

    it("encode URI actions and apply the 1000-character limit to the encoded URI", () => {
      expect(
        uriAction("Open", `https://m.example.com/${THAI}?q=a b`, {
          desktopUri: `https://example.com/${THAI}`,
        })
      ).toStrictEqual({
        altUri: { desktop: `https://example.com/${THAI_ENCODED}` },
        label: "Open",
        type: "uri",
        uri: `https://m.example.com/${THAI_ENCODED}?q=a%20b`,
      });
      // 120 Thai characters: 140 raw, 1100 once encoded.
      expectInvalid(
        () => uriAction("Open", `https://example.com/${"ก".repeat(120)}`),
        "action.uri must be at most 1000 characters once percent-encoded (got 1100)"
      );
    });

    it("drop the spaces written in a tel: number, as cards and rich answers do", () => {
      expect(uriAction("Call", "tel:+66 2 123 4567").uri).toBe(
        "tel:+6621234567"
      );
      expect(uriAction("Call", "tel:+6621234567").uri).toBe("tel:+6621234567");
      const call = {
        label: "Call",
        type: "uri",
        uri: "tel:+66 2 123 4567",
      } as const;
      expect(quickReplyItem(call).action).toMatchObject({
        uri: "tel:+6621234567",
      });
      expect(
        withQuickReplies(lineText("Hi"), [call]).quickReply?.items[0]?.action
      ).toMatchObject({
        uri: "tel:+6621234567",
      });
      expect(
        lineImagemap(
          imagemapInput({
            actions: [
              { area: tapArea, linkUri: "tel:+66 2 123 4567", type: "uri" },
            ],
          })
        ).actions[0]
      ).toMatchObject({ linkUri: "tel:+6621234567" });
      // Spaces anywhere else in an opaque URI still make it invalid.
      expectInvalid(
        () => uriAction("Open", "line:some path"),
        "action.uri must not contain whitespace"
      );
    });

    it("encode imagemap URLs", () => {
      const message = lineImagemap(
        imagemapInput({
          actions: [
            {
              area: tapArea,
              linkUri: `https://example.com/${THAI}`,
              type: "uri",
            },
            { area: tapArea, text: THAI, type: "message" },
          ],
          baseUrl: `https://cdn.example.com/${THAI}/map`,
          video: {
            area: tapArea,
            externalLink: {
              label: "More",
              linkUri: `https://example.com/${THAI}`,
            },
            originalContentUrl: `https://cdn.example.com/${THAI}.mp4`,
            previewImageUrl: RAW_PREVIEW,
          },
        })
      );
      expect(message.baseUrl).toBe(
        `https://cdn.example.com/${THAI_ENCODED}/map`
      );
      expect(message.actions).toStrictEqual([
        {
          area: tapArea,
          linkUri: `https://example.com/${THAI_ENCODED}`,
          type: "uri",
        },
        { area: tapArea, text: THAI, type: "message" },
      ]);
      expect(message.video).toStrictEqual({
        area: tapArea,
        externalLink: {
          label: "More",
          linkUri: `https://example.com/${THAI_ENCODED}`,
        },
        originalContentUrl: `https://cdn.example.com/${THAI_ENCODED}.mp4`,
        previewImageUrl: ENCODED_PREVIEW,
      });
    });

    it("keep an imagemap base URL without a trailing slash, since LINE appends /1040", () => {
      expect(
        lineImagemap(imagemapInput({ baseUrl: "https://img.example.com" }))
          .baseUrl
      ).toBe("https://img.example.com");
    });

    it("encode template images and action URIs without touching the input", () => {
      const template = buttons({
        actions: [
          { label: "Open", type: "uri", uri: `https://example.com/${THAI}` },
          messageAction("Yes"),
        ],
        defaultAction: { type: "uri", uri: `https://example.com/${THAI}/d` },
        thumbnailImageUrl: RAW_PREVIEW,
      });
      const snapshot = structuredClone(template);

      const message = lineTemplate("Menu", template);

      expect(message.template).toMatchObject({
        actions: [
          { uri: `https://example.com/${THAI_ENCODED}` },
          { text: "Yes", type: "message" },
        ],
        defaultAction: { uri: `https://example.com/${THAI_ENCODED}/d` },
        thumbnailImageUrl: ENCODED_PREVIEW,
      });
      expect(template).toStrictEqual(snapshot);

      const columns = lineTemplate(
        "Menu",
        carousel([
          column({ thumbnailImageUrl: RAW_PREVIEW }),
          column({ thumbnailImageUrl: RAW_PREVIEW }),
        ])
      );
      expect(columns.template).toMatchObject({
        columns: [
          { thumbnailImageUrl: ENCODED_PREVIEW },
          { thumbnailImageUrl: ENCODED_PREVIEW },
        ],
      });

      const images = lineTemplate("Pics", {
        columns: [
          {
            action: {
              label: "See",
              type: "uri",
              uri: `https://example.com/${THAI}`,
            },
            imageUrl: RAW_PREVIEW,
          },
        ],
        type: "image_carousel",
      });
      expect(images.template).toStrictEqual({
        columns: [
          {
            action: {
              label: "See",
              type: "uri",
              uri: `https://example.com/${THAI_ENCODED}`,
            },
            imageUrl: ENCODED_PREVIEW,
          },
        ],
        type: "image_carousel",
      });
    });

    it("encode quick reply icons and URIs without touching the input", () => {
      const action: LineAction = {
        label: "Open",
        type: "uri",
        uri: `https://example.com/${THAI}`,
      };

      const item = quickReplyItem(action, RAW_PREVIEW);

      expect(item).toStrictEqual({
        action: {
          label: "Open",
          type: "uri",
          uri: `https://example.com/${THAI_ENCODED}`,
        },
        imageUrl: ENCODED_PREVIEW,
        type: "action",
      });
      expect(action.type === "uri" && action.uri).toBe(
        `https://example.com/${THAI}`
      );

      const message = withQuickReplies(lineText("Hi"), [
        action,
        { action: messageAction("Yes"), imageUrl: RAW_PREVIEW, type: "action" },
      ]);
      expect(message.quickReply?.items).toStrictEqual([
        {
          action: {
            label: "Open",
            type: "uri",
            uri: `https://example.com/${THAI_ENCODED}`,
          },
          type: "action",
        },
        {
          action: messageAction("Yes"),
          imageUrl: ENCODED_PREVIEW,
          type: "action",
        },
      ]);
    });

    it("encode the sender icon without touching the input", () => {
      const sender = { iconUrl: RAW_IMAGE, name: "Cony" };
      expect(withSender(lineText("Hi"), sender).sender).toStrictEqual({
        iconUrl: ENCODED_IMAGE,
        name: "Cony",
      });
      expect(sender.iconUrl).toBe(RAW_IMAGE);
      expectInvalid(
        () => withSender(lineText("Hi"), { iconUrl: LONG_THAI_URL }),
        "sender.iconUrl must be at most 2000 characters once percent-encoded (got 5428)"
      );
    });

    it("keep the usual errors for values that are not URLs", () => {
      expectInvalid(
        () => lineImage("not a url"),
        "message.originalContentUrl must be an HTTPS URL"
      );
      expectInvalid(
        () => lineImage(""),
        "message.originalContentUrl must not be empty"
      );
      expectInvalid(
        () => lineImage(`http://example.com/${THAI}.png`),
        "message.originalContentUrl must be an HTTPS URL"
      );
    });
  });

  describe("object-literal postables", () => {
    it("encode the shapes they build", () => {
      expect(nativePostableToMessages({ image: RAW_IMAGE })).toStrictEqual([
        {
          originalContentUrl: ENCODED_IMAGE,
          previewImageUrl: ENCODED_IMAGE,
          type: "image",
        },
      ]);
      expect(
        nativePostableToMessages({
          video: {
            originalContentUrl: RAW_IMAGE,
            previewImageUrl: RAW_PREVIEW,
          },
        })
      ).toStrictEqual([
        {
          originalContentUrl: ENCODED_IMAGE,
          previewImageUrl: ENCODED_PREVIEW,
          type: "video",
        },
      ]);
      expect(
        nativePostableToMessages({
          audio: { duration: 1000, originalContentUrl: RAW_IMAGE },
        })
      ).toStrictEqual([
        { duration: 1000, originalContentUrl: ENCODED_IMAGE, type: "audio" },
      ]);
      expect(
        nativePostableToMessages({
          template: {
            altText: "Menu",
            template: buttons({ thumbnailImageUrl: RAW_PREVIEW }),
          },
        })?.[0]
      ).toMatchObject({ template: { thumbnailImageUrl: ENCODED_PREVIEW } });
      expect(
        nativePostableToMessages({
          imagemap: imagemapInput({ baseUrl: RAW_PREVIEW }),
        })?.[0]
      ).toMatchObject({ baseUrl: ENCODED_PREVIEW });
    });

    it("send whole message objects as written", () => {
      const raw = {
        originalContentUrl: `https://cdn.example.com/${THAI}.png`,
        previewImageUrl: ENCODED_PREVIEW,
        type: "image",
      };
      expect(nativePostableToMessages({ lineMessages: [raw] })).toStrictEqual([
        raw,
      ]);
      expect(nativePostableToMessages(raw)).toStrictEqual([raw]);
    });
  });

  describe("validateLineMessage", () => {
    const image = (url: string) => ({
      originalContentUrl: url,
      previewImageUrl: IMAGE_URL,
      type: "image",
    });

    it("accepts raw non-ASCII and already-encoded URLs without rewriting them", () => {
      const raw = image(`https://cdn.example.com/${THAI}.png`);
      expect(() => validateLineMessage(raw)).not.toThrow();
      expect(raw.originalContentUrl).toBe(
        `https://cdn.example.com/${THAI}.png`
      );
      expect(() => validateLineMessage(image(ENCODED_IMAGE))).not.toThrow();
      expect(() =>
        validateLineMessage({
          ...lineText("Hi"),
          quickReply: {
            items: [
              {
                action: {
                  label: "Go",
                  type: "uri",
                  uri: `https://example.com/${THAI}`,
                },
                imageUrl: RAW_PREVIEW,
                type: "action",
              },
            ],
          },
          sender: { iconUrl: RAW_PREVIEW },
        })
      ).not.toThrow();
    });

    it("rejects whitespace, which a sent URL must carry encoded", () => {
      for (const url of [
        "https://cdn.example.com/my photo.png",
        " https://cdn.example.com/photo.png",
        "https://cdn.example.com/photo.png\n",
        "https://cdn.example.com/a\tb.png",
        "https://cdn.example.com/a　b.png",
      ]) {
        expectInvalid(
          () => validateLineMessage(image(url)),
          "message.originalContentUrl must not contain whitespace"
        );
      }
      expectInvalid(
        () =>
          validateLineMessage({
            ...lineText("Hi"),
            quickReply: {
              items: [
                {
                  action: {
                    label: "Call",
                    type: "uri",
                    uri: "tel:+66 2 123 4567",
                  },
                  type: "action",
                },
              ],
            },
          }),
        "message.quickReply.items[0].action.uri must not contain whitespace"
      );
    });

    it("measures URL limits on the encoded form", () => {
      expect(() =>
        validateLineMessage(image(thaiUrlEncodedTo(2000)))
      ).not.toThrow();
      expectInvalid(
        () => validateLineMessage(image(thaiUrlEncodedTo(2001))),
        "message.originalContentUrl must be at most 2000 characters once percent-encoded (got 2001)"
      );
      expectInvalid(
        () => validateLineMessage(image(LONG_THAI_URL)),
        "message.originalContentUrl must be at most 2000 characters once percent-encoded (got 5428)"
      );
      expectInvalid(
        () =>
          validateLineMessage({
            ...lineImagemap(imagemapInput()),
            actions: [
              {
                area: tapArea,
                linkUri: `https://example.com/${"ก".repeat(120)}`,
                type: "uri",
              },
            ],
          }),
        "message.actions[0].linkUri must be at most 1000 characters once percent-encoded (got 1100)"
      );
      // ASCII URLs read the same as before.
      expectInvalid(
        () => validateLineMessage(image(httpsUrl(2001))),
        "message.originalContentUrl must be at most 2000 characters (got 2001)"
      );
    });
  });
});

// ---------------------------------------------------------------------------
// Fallback text
// ---------------------------------------------------------------------------

describe("lineMessageFallbackText", () => {
  it("returns text, with legacy LINE emoji spelled out", () => {
    expect(lineMessageFallbackText(lineText("Hello"))).toBe("Hello");
    expect(
      lineMessageFallbackText({
        emojis: [{ emojiId: "001", index: 0, productId: PRODUCT_ID }],
        text: "$ costs $5",
        type: "text",
      })
    ).toBe("(emoji) costs $5");
  });

  it("resolves textV2 substitutions and escaped braces", () => {
    const message = lineTextV2("{a} {b} {c} {{x}}", {
      a: lineMention(USER_ID),
      b: lineMentionAll(),
      c: lineEmoji(PRODUCT_ID, "001"),
    });
    expect(lineMessageFallbackText(message)).toBe("@user @All (emoji) {x}");
  });

  it("shows malformed or unresolved textV2 as best it can", () => {
    expect(lineMessageFallbackText({ text: "{oops", type: "textV2" })).toBe(
      "{oops"
    );
    expect(lineMessageFallbackText({ text: "Hi {who}", type: "textV2" })).toBe(
      "Hi {who}"
    );
  });

  it("labels stickers and coupons", () => {
    expect(lineMessageFallbackText(lineSticker("446", "1988"))).toBe(
      "[Sticker]"
    );
    expect(lineMessageFallbackText(lineCoupon("C"))).toBe("[Coupon]");
  });

  it("returns the content URL of media", () => {
    expect(lineMessageFallbackText(lineImage(IMAGE_URL, PREVIEW_URL))).toBe(
      IMAGE_URL
    );
    expect(
      lineMessageFallbackText(
        lineVideo("https://example.com/v.mp4", PREVIEW_URL)
      )
    ).toBe("https://example.com/v.mp4");
    expect(
      lineMessageFallbackText(lineAudio("https://example.com/a.m4a", 1))
    ).toBe("https://example.com/a.m4a");
  });

  it("returns a location's title, address, and a map link", () => {
    expect(
      lineMessageFallbackText(
        lineLocation({
          address: "Tokyo",
          latitude: 35.6786,
          longitude: 139.7369,
          title: "LY",
        })
      )
    ).toBe("LY\nTokyo\nhttps://www.google.com/maps?q=35.6786,139.7369");
  });

  it("returns the alt text of Flex, template, and imagemap messages", () => {
    expect(
      lineMessageFallbackText(lineFlex("Your order", textBubble("x")))
    ).toBe("Your order");
    expect(lineMessageFallbackText(lineTemplate("Pick one", buttons()))).toBe(
      "Pick one"
    );
    expect(
      lineMessageFallbackText(lineImagemap(imagemapInput({ altText: "Map" })))
    ).toBe("Map");
  });

  it("returns nothing for an unknown type", () => {
    expect(lineMessageFallbackText({ type: "file" } as never)).toBe("");
  });
});

// ---------------------------------------------------------------------------
// PostableObject
// ---------------------------------------------------------------------------

describe("LineMessagesPostable", () => {
  it("is a Chat SDK postable object", () => {
    const postable = linePostable(lineText("Hi"));
    expect(isPostableObject(postable)).toBe(true);
    expect(postable.$$typeof).toBe(Symbol.for("chat.postable"));
    expect(postable.kind).toBe(LINE_MESSAGES_KIND);
    expect(LINE_MESSAGES_KIND).toBe("line.messages");
  });

  it("is supported only by the LINE adapter", () => {
    const postable = linePostable(lineText("Hi"));
    expect(postable.isSupported(createMockAdapter("line"))).toBe(true);
    expect(postable.isSupported(createMockAdapter("slack"))).toBe(false);
  });

  it("accepts one message or a list", () => {
    expect(linePostable(lineText("Hi")).getPostData()).toStrictEqual({
      messages: [{ text: "Hi", type: "text" }],
    });
    expect(
      linePostable([lineText("Hi"), lineSticker("446", "1988")]).getPostData()
        .messages
    ).toHaveLength(2);
  });

  it("validates eagerly", () => {
    expectInvalid(() => linePostable([]), "messages must not be empty");
    expectInvalid(
      () => linePostable([lineText("ok"), { text: "", type: "text" }]),
      "messages[1].text must not be empty"
    );
    expectInvalid(
      () => new LineMessagesPostable([{ type: "nope" } as never]),
      "messages[0].type must be one of"
    );
  });

  it("hands out copies the adapter may adjust", () => {
    const message = lineText("Hi");
    const postable = linePostable([message]);
    const first = postable.getPostData();
    (first.messages[0] as { quoteToken?: string }).quoteToken = "q";
    expect(postable.getPostData().messages[0]).toStrictEqual({
      text: "Hi",
      type: "text",
    });
    expect(message).toStrictEqual({ text: "Hi", type: "text" });
  });

  it("builds fallback text from every message", () => {
    const postable = linePostable([
      lineSticker("446", "1988"),
      lineText("Thanks for your order"),
      lineFlex("Receipt", textBubble("x")),
    ]);
    expect(postable.getFallbackText()).toBe(
      "[Sticker]\n\nThanks for your order\n\nReceipt"
    );
  });

  it("uses the given fallback text", () => {
    const postable = linePostable(lineSticker("446", "1988"), {
      fallbackText: "👋",
    });
    expect(postable.getFallbackText()).toBe("👋");
    expect(
      linePostable(lineSticker("446", "1988"), {
        fallbackText: "",
      }).getFallbackText()
    ).toBe("[Sticker]");
  });

  it("records where it was posted", () => {
    const postable = linePostable(lineText("Hi"));
    expect(postable.postedContext).toBeUndefined();
    expect(postable.id).toBe("");
    expect(postable.threadId).toBe("");

    const adapter = createMockAdapter("line");
    postable.onPosted({ adapter, messageId: "m1", threadId: "line:t" });
    expect(postable.postedContext).toStrictEqual({
      adapter,
      messageId: "m1",
      threadId: "line:t",
    });
    expect(postable.id).toBe("m1");
    expect(postable.threadId).toBe("line:t");
  });

  describe("thread.post", () => {
    const threadFor = (
      adapter: ReturnType<typeof createMockAdapter>,
      id: string
    ) =>
      new ThreadImpl({
        adapter,
        channelId: id,
        id,
        stateAdapter: createMockState(),
      });

    it("sends native messages through postObject on LINE", async () => {
      const postObject = vi.fn().mockResolvedValue({
        id: "sent-1",
        raw: {},
        threadId: "line:B:user:U1",
      });
      const adapter = createMockAdapter("line", { postObject });
      const postable = linePostable([
        lineSticker("446", "1988"),
        lineText("Hi"),
      ]);

      const result = await threadFor(adapter, "line:B:user:U1").post(postable);

      expect(result).toBe(postable);
      expect(postObject).toHaveBeenCalledWith(
        "line:B:user:U1",
        LINE_MESSAGES_KIND,
        {
          messages: [
            { packageId: "446", stickerId: "1988", type: "sticker" },
            { text: "Hi", type: "text" },
          ],
        }
      );
      expect(adapter.postMessage).not.toHaveBeenCalled();
      expect(postable.id).toBe("sent-1");
      expect(postable.postedContext?.adapter).toBe(adapter);
    });

    it("posts the fallback text on other platforms", async () => {
      const adapter = createMockAdapter("slack");
      const postable = linePostable([
        lineSticker("446", "1988"),
        lineText("Hi"),
      ]);

      await threadFor(adapter, "slack:C1:T1").post(postable);

      expect(adapter.postMessage).toHaveBeenCalledWith(
        "slack:C1:T1",
        "[Sticker]\n\nHi"
      );
      expect(postable.id).toBe("msg-1");
      expect(postable.threadId).toBe("slack:C1:T1");
    });
  });
});

describe("isLineMessagesPostData", () => {
  it("accepts objects holding message-like objects", () => {
    expect(isLineMessagesPostData({ messages: [lineText("Hi")] })).toBe(true);
    expect(
      isLineMessagesPostData(linePostable(lineText("Hi")).getPostData())
    ).toBe(true);
    expect(isLineMessagesPostData({ messages: [] })).toBe(true);
  });

  it("rejects anything else without throwing", () => {
    for (const value of [
      null,
      undefined,
      "messages",
      [],
      {},
      { messages: "x" },
      { messages: [null] },
      { messages: [{ text: "Hi" }] },
      { messages: [{ type: 1 }] },
    ]) {
      expect(isLineMessagesPostData(value)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Object-literal postables
// ---------------------------------------------------------------------------

describe("nativePostableToMessages", () => {
  describe("Chat SDK postables fall through", () => {
    it("returns null for strings and Chat SDK shapes", () => {
      for (const value of [
        "hello",
        { markdown: "**hi**" },
        { markdown: "**hi**", quoteToken: "q" },
        { raw: "hi" },
        { raw: "hi", files: [] },
        { ast: parseMarkdown("hi") },
        { ast: parseMarkdown("hi"), quoteToken: "q" },
        { card: Card({ title: "Hi" }) },
        { card: Card({ title: "Hi" }), fallbackText: "Hi" },
        Card({ title: "Hi" }),
      ]) {
        expect(nativePostableToMessages(value)).toBeNull();
      }
    });

    it("returns null for values that are not postable objects", () => {
      for (const value of [
        null,
        undefined,
        42,
        true,
        [],
        [lineText("x")],
        {},
        { foo: 1 },
      ]) {
        expect(nativePostableToMessages(value)).toBeNull();
      }
      expect(nativePostableToMessages({ type: "paragraph" })).toBeNull();
    });
  });

  describe("text", () => {
    it("treats a plain { text } as a text message", () => {
      expect(nativePostableToMessages({ text: "Hi" })).toStrictEqual([
        { text: "Hi", type: "text" },
      ]);
    });

    it("applies quoteToken, mentions, and emojis", () => {
      expect(
        nativePostableToMessages({
          emojis: [{ emojiId: "001", index: 10, productId: PRODUCT_ID }],
          mentions: [{ index: 3, length: 6, userId: USER_ID }],
          quoteToken: "q",
          text: "Hi @Alice $",
        })
      ).toStrictEqual([
        {
          quoteToken: "q",
          substitution: {
            emoji0: { emojiId: "001", productId: PRODUCT_ID, type: "emoji" },
            mention0: {
              mentionee: { type: "user", userId: USER_ID },
              type: "mention",
            },
          },
          text: "Hi {mention0} {emoji0}",
          type: "textV2",
        },
      ]);
    });

    it("treats raw text with LINE options as verbatim text", () => {
      expect(
        nativePostableToMessages({
          mentions: [{ all: true, index: 0, length: 4 }],
          raw: "@All standup",
        })
      ).toStrictEqual([
        {
          substitution: {
            mention0: { mentionee: { type: "all" }, type: "mention" },
          },
          text: "{mention0} standup",
          type: "textV2",
        },
      ]);
      expect(
        nativePostableToMessages({ quoteToken: "q", raw: "Sure" })
      ).toStrictEqual([{ quoteToken: "q", text: "Sure", type: "text" }]);
    });

    it("rejects malformed text options", () => {
      expectInvalid(
        () => nativePostableToMessages({ text: 42 }),
        "text must be a string"
      );
      expectInvalid(
        () => nativePostableToMessages({ quoteToken: 5, text: "Hi" }),
        "quoteToken must be a string"
      );
      expectInvalid(
        () => nativePostableToMessages({ mentions: "@all", text: "Hi" }),
        "mentions must be an array"
      );
      expectInvalid(
        () =>
          nativePostableToMessages({
            mentions: [{ index: 0, length: 9, userId: USER_ID }],
            text: "Hi",
          }),
        "mentions[0] runs past the end of the text"
      );
      expectInvalid(
        () => nativePostableToMessages({ files: [{}], text: "Hi" }),
        "files cannot be combined with text; post them separately"
      );
      expectInvalid(
        () =>
          nativePostableToMessages({
            attachments: [{}],
            mentions: [],
            raw: "Hi",
          }),
        "attachments cannot be combined with raw text with LINE options"
      );
    });
  });

  describe("PunGrumpy-compatible shapes", () => {
    const flexContents = textBubble("Hello");

    it("converts flex", () => {
      expect(
        nativePostableToMessages({
          flex: { altText: "Hello", contents: flexContents },
        })
      ).toStrictEqual([
        { altText: "Hello", contents: flexContents, type: "flex" },
      ]);
      expectInvalid(
        () =>
          nativePostableToMessages({
            flex: { altText: "", contents: flexContents },
          }),
        "flex.altText must not be empty"
      );
      expectInvalid(
        () => nativePostableToMessages({ flex: "x" }),
        "flex must be an object"
      );
    });

    it("converts image, including a bare URL", () => {
      expect(
        nativePostableToMessages({
          image: {
            originalContentUrl: IMAGE_URL,
            previewImageUrl: PREVIEW_URL,
          },
        })
      ).toStrictEqual([
        {
          originalContentUrl: IMAGE_URL,
          previewImageUrl: PREVIEW_URL,
          type: "image",
        },
      ]);
      expect(nativePostableToMessages({ image: IMAGE_URL })).toStrictEqual([
        {
          originalContentUrl: IMAGE_URL,
          previewImageUrl: IMAGE_URL,
          type: "image",
        },
      ]);
      expectInvalid(
        () =>
          nativePostableToMessages({
            image: { originalContentUrl: "http://x.test/a.png" },
          }),
        "image.originalContentUrl must be an HTTPS URL"
      );
    });

    it("converts video and audio", () => {
      expect(
        nativePostableToMessages({
          video: {
            originalContentUrl: "https://example.com/v.mp4",
            previewImageUrl: PREVIEW_URL,
            trackingId: "t1",
          },
        })
      ).toStrictEqual([
        {
          originalContentUrl: "https://example.com/v.mp4",
          previewImageUrl: PREVIEW_URL,
          trackingId: "t1",
          type: "video",
        },
      ]);
      expect(
        nativePostableToMessages({
          audio: {
            duration: 1500,
            originalContentUrl: "https://example.com/a.m4a",
          },
        })
      ).toStrictEqual([
        {
          duration: 1500,
          originalContentUrl: "https://example.com/a.m4a",
          type: "audio",
        },
      ]);
      expectInvalid(
        () =>
          nativePostableToMessages({
            audio: { originalContentUrl: IMAGE_URL },
          }),
        "audio.duration must be an integer"
      );
    });

    it("converts location", () => {
      const location = {
        address: "Tokyo",
        latitude: 35.6,
        longitude: 139.7,
        title: "LY",
      };
      expect(nativePostableToMessages({ location })).toStrictEqual([
        { ...location, type: "location" },
      ]);
      expectInvalid(
        () =>
          nativePostableToMessages({
            location: { ...location, latitude: 120 },
          }),
        "location.latitude must be between -90 and 90 (got 120)"
      );
    });

    it("converts a sticker, quoting it and dropping resourceType", () => {
      expect(
        nativePostableToMessages({
          quoteToken: "q",
          sticker: {
            packageId: "446",
            resourceType: "STATIC",
            stickerId: "1988",
          },
        })
      ).toStrictEqual([
        {
          packageId: "446",
          quoteToken: "q",
          stickerId: "1988",
          type: "sticker",
        },
      ]);
    });

    it("rejects options the message type cannot carry", () => {
      expectInvalid(
        () => nativePostableToMessages({ image: IMAGE_URL, quoteToken: "q" }),
        "quoteToken cannot be used with image; LINE quotes only from text, textV2, and sticker messages"
      );
      expectInvalid(
        () =>
          nativePostableToMessages({
            mentions: [{ all: true, index: 0, length: 1 }],
            sticker: { packageId: "446", stickerId: "1988" },
          }),
        "mentions cannot be used with sticker"
      );
      expectInvalid(
        () =>
          nativePostableToMessages({
            emojis: [{ emojiId: "001", index: 0, productId: PRODUCT_ID }],
            flex: { altText: "x", contents: flexContents },
          }),
        "emojis cannot be used with flex"
      );
      expectInvalid(
        () => nativePostableToMessages({ files: [{}], image: IMAGE_URL }),
        "files cannot be combined with image"
      );
      expect(
        nativePostableToMessages({ image: IMAGE_URL, mentions: [] })
      ).toHaveLength(1);
    });
  });

  describe("this adapter's shapes", () => {
    it("converts imagemap and template", () => {
      expect(
        nativePostableToMessages({ imagemap: imagemapInput() })
      ).toStrictEqual([lineImagemap(imagemapInput())]);
      expect(
        nativePostableToMessages({
          template: { altText: "Pick", template: buttons() },
        })
      ).toStrictEqual([lineTemplate("Pick", buttons())]);
      expectInvalid(
        () =>
          nativePostableToMessages({
            imagemap: imagemapInput({ baseUrl: "nope" }),
          }),
        "imagemap.baseUrl must be an HTTPS URL"
      );
      expectInvalid(
        () => nativePostableToMessages({ template: { altText: "Pick" } }),
        "template.template must be an object"
      );
    });

    it("passes lineMessages through as copies", () => {
      const input = [lineText("Hi"), lineSticker("446", "1988")];
      const output = nativePostableToMessages({ lineMessages: input });
      expect(output).toStrictEqual(input);
      expect(output?.[0]).not.toBe(input[0]);
      (output?.[0] as { quoteToken?: string }).quoteToken = "q";
      expect(input[0]).toStrictEqual({ text: "Hi", type: "text" });
    });

    it("validates lineMessages", () => {
      expectInvalid(
        () => nativePostableToMessages({ lineMessages: [] }),
        "lineMessages must not be empty"
      );
      expectInvalid(
        () =>
          nativePostableToMessages({
            lineMessages: [lineText("ok"), { type: "text" }],
          }),
        "lineMessages[1].text must be a string"
      );
      expectInvalid(
        () =>
          nativePostableToMessages({
            lineMessages: [lineText("ok")],
            quoteToken: "q",
          }),
        "quoteToken cannot be used with lineMessages"
      );
    });

    it("accepts a bare LINE message object", () => {
      const message = withQuickReplies(lineText("Pick"), [
        messageAction("Yes"),
      ]);
      const output = nativePostableToMessages(message);
      expect(output).toStrictEqual([message]);
      expect(output?.[0]).not.toBe(message);
      expectInvalid(
        () =>
          nativePostableToMessages({
            packageId: "",
            stickerId: "1",
            type: "sticker",
          }),
        "message.packageId must not be empty"
      );
      expectInvalid(
        () =>
          nativePostableToMessages({ files: [{}], text: "Hi", type: "text" }),
        "files cannot be combined with a text message"
      );
      expect(
        nativePostableToMessages({
          attachments: [],
          files: [],
          text: "Hi",
          type: "text",
        })
      ).toStrictEqual([{ text: "Hi", type: "text" }]);
    });

    it("unwraps a LineMessagesPostable", () => {
      const postable = linePostable([lineSticker("446", "1988")]);
      expect(nativePostableToMessages(postable)).toStrictEqual([
        { packageId: "446", stickerId: "1988", type: "sticker" },
      ]);
    });
  });
});

// ---------------------------------------------------------------------------
// Adapter helpers
// ---------------------------------------------------------------------------

describe("adapter helpers", () => {
  it("isQuotableMessage picks text, textV2, and sticker", () => {
    expect(isQuotableMessage(lineText("Hi"))).toBe(true);
    expect(isQuotableMessage(lineTextV2("{a}", { a: lineMentionAll() }))).toBe(
      true
    );
    expect(isQuotableMessage(lineSticker("446", "1988"))).toBe(true);
    expect(isQuotableMessage(lineImage(IMAGE_URL))).toBe(false);
    expect(isQuotableMessage(lineFlex("x", textBubble("x")))).toBe(false);
  });

  it("hasMentionSubstitution finds mentions but not emoji", () => {
    expect(hasMentionSubstitution([lineText("Hi")])).toBe(false);
    expect(
      hasMentionSubstitution([
        lineText("$", {
          emojis: [{ emojiId: "001", index: 0, productId: PRODUCT_ID }],
        }),
      ])
    ).toBe(false);
    expect(
      hasMentionSubstitution([
        lineSticker("446", "1988"),
        lineText("@All", { mentions: [{ all: true, index: 0, length: 4 }] }),
      ])
    ).toBe(true);
  });

  it("postableQuoteToken reads a quote token off any postable", () => {
    expect(postableQuoteToken({ markdown: "**hi**", quoteToken: "q" })).toBe(
      "q"
    );
    expect(postableQuoteToken({ markdown: "**hi**" })).toBeUndefined();
    expect(postableQuoteToken("hi")).toBeUndefined();
    expectInvalid(
      () => postableQuoteToken({ quoteToken: "" }),
      "quoteToken must not be empty"
    );
  });
});
