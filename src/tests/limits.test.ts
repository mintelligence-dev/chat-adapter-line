import { ValidationError } from "@chat-adapter/shared";
import { createMockState } from "@chat-adapter/tests";
import type { CardElement } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALT_TEXT_LIMIT as CARD_ALT_TEXT_LIMIT,
  QUICK_REPLY_LABEL_LIMIT as CARD_QUICK_REPLY_LABEL_LIMIT,
  URI_ACTION_LIMIT as CARD_URI_ACTION_LIMIT,
  cardToFlex,
  DISPLAY_TEXT_LIMIT,
  FLEX_IMAGE_URL_LIMIT,
  QUICK_REPLY_LIMIT,
} from "../format/cards";
import {
  FLEX_ALT_TEXT_LIMIT,
  FLEX_ACTION_LABEL_LIMIT as FLEX_LABEL_LIMIT,
} from "../format/flex";
import {
  lineFlex,
  lineImage,
  lineText,
  QUICK_REPLY_ITEM_LIMIT as MESSAGES_QUICK_REPLY_ITEM_LIMIT,
  QUICK_REPLY_LABEL_LIMIT as MESSAGES_QUICK_REPLY_LABEL_LIMIT,
  postbackAction,
  uriAction,
  validateLineMessage,
  withQuickReplies,
} from "../format/messages";
import { markdownToFlex } from "../format/rich";
import {
  ACTION_LABEL_LIMIT,
  ACTION_TEXT_LIMIT,
  ALT_TEXT_LIMIT,
  encodeLineUrl,
  encodeLinkUri,
  FLEX_ACTION_LABEL_LIMIT,
  LINE_MEDIA_URL_LIMIT,
  MEDIA_URL_SCHEMES,
  QUICK_REPLY_ITEM_LIMIT,
  QUICK_REPLY_LABEL_LIMIT,
  SENDER_NAME_LIMIT,
  toActionUri,
  toFlexImageUrl,
  URI_ACTION_LIMIT,
  URI_ACTION_SCHEMES,
} from "../limits";
import { encodeLineUrl as mediaEncodeLineUrl } from "../media";
import type {
  LineFlexBubble,
  LineFlexComponent,
  LineFlexMessage,
  LineUriAction,
} from "../types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Thai "search", and the same word percent-encoded as UTF-8. */
const THAI_PATH = "ค้นหา";
const THAI_PATH_ENCODED = "%E0%B8%84%E0%B9%89%E0%B8%99%E0%B8%AB%E0%B8%B2";

/** An https origin whose Thai host and top-level domain are punycode. */
const PUNYCODE_ORIGIN = /^https:\/\/xn--[^/]+\.xn--[^/]+\/$/;

/** An https link exactly `length` characters long, already in encoded form. */
function linkOf(length: number): string {
  const base = "https://example.com/?q=";
  return base + "a".repeat(length - base.length);
}

/** An https PNG URL exactly `length` characters long, already in encoded form. */
function imageOf(length: number): string {
  const base = "https://example.com/";
  return `${base}${"a".repeat(length - base.length - 4)}.png`;
}

/** `length` copies of `a`: ASCII, so a clamp to `limit` is exactly `limit` long. */
const text = (length: number): string => "a".repeat(length);

function bodyOf(message: LineFlexMessage | undefined): LineFlexComponent[] {
  return (
    (message?.contents as LineFlexBubble | undefined)?.body?.contents ?? []
  );
}

function* walk(component: LineFlexComponent): Generator<LineFlexComponent> {
  yield component;
  const { contents } = component;
  if (Array.isArray(contents)) {
    for (const child of contents as LineFlexComponent[]) {
      yield* walk(child);
    }
  }
}

/** Every component of a message, depth first. */
function componentsOf(
  message: LineFlexMessage | undefined
): LineFlexComponent[] {
  return bodyOf(message).flatMap((block) => [...walk(block)]);
}

function card(
  children: unknown[],
  extra: Partial<CardElement> = {}
): CardElement {
  return { children, type: "card", ...extra } as CardElement;
}

const button = (id: string, label: string) => ({ id, label, type: "button" });

const actions = (...children: unknown[]) => ({ children, type: "actions" });

function renderCard(element: CardElement, altText = "Card") {
  return cardToFlex(element, { altText, state: createMockState() });
}

/** True when `build` succeeds; false when it throws LINE's ValidationError. */
function accepts(build: () => unknown): boolean {
  try {
    build();
    return true;
  } catch (error) {
    if (error instanceof ValidationError) {
      return false;
    }
    throw error;
  }
}

/** The `uri` a card link element opens, or undefined when it shows as text. */
async function cardLinkUri(url: string): Promise<string | undefined> {
  const { message } = await renderCard(
    card([{ label: "Go", type: "link", url }])
  );
  const [link] = bodyOf(message);
  return (link?.action as LineUriAction | undefined)?.uri;
}

/** The `uri` a rich answer's link opens, or undefined when it stays text. */
function richLinkUri(url: string): string | undefined {
  // Angle brackets keep the Markdown parser from reading into the URL.
  const [block] = bodyOf(markdownToFlex(`[Go](<${url}>)`)[0]);
  return (block?.action as LineUriAction | undefined)?.uri;
}

/** The `uri` `uriAction` returns, or undefined when it refuses the link. */
function builderLinkUri(url: string): string | undefined {
  let uri: string | undefined;
  return accepts(() => {
    uri = uriAction("Go", url).uri;
  })
    ? uri
    : undefined;
}

/** The hero `url` of a card with this image, or undefined when it is dropped. */
async function cardHeroUrl(url: string): Promise<string | undefined> {
  const { message } = await renderCard(card([], { imageUrl: url }));
  return (message.contents as LineFlexBubble).hero?.url as string | undefined;
}

/** The Flex image `url` a rich answer shows for this image, if any. */
function richImageUrl(url: string): string | undefined {
  const image = componentsOf(markdownToFlex(`![](<${url}>)`)[0]).find(
    (component) => component.type === "image"
  );
  return image?.url as string | undefined;
}

beforeEach(() => {
  // Every rule here is pure; fail loudly if anything reaches for the network.
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("network access is disabled in tests");
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// The rules themselves
// ---------------------------------------------------------------------------

describe("limits", () => {
  it("match LINE's documented limits", () => {
    expect(ALT_TEXT_LIMIT).toBe(1500);
    expect(ACTION_LABEL_LIMIT).toBe(20);
    expect(FLEX_ACTION_LABEL_LIMIT).toBe(40);
    expect(ACTION_TEXT_LIMIT).toBe(300);
    expect(QUICK_REPLY_ITEM_LIMIT).toBe(13);
    expect(QUICK_REPLY_LABEL_LIMIT).toBe(20);
    expect(SENDER_NAME_LIMIT).toBe(20);
    expect(URI_ACTION_LIMIT).toBe(1000);
    expect(LINE_MEDIA_URL_LIMIT).toBe(2000);
    expect([...URI_ACTION_SCHEMES].sort()).toEqual([
      "http:",
      "https:",
      "line:",
      "tel:",
    ]);
    expect([...MEDIA_URL_SCHEMES]).toEqual(["https:"]);
  });

  it("keep the names cards, messages, and flex exported before, with the same values", () => {
    expect([CARD_ALT_TEXT_LIMIT, FLEX_ALT_TEXT_LIMIT]).toEqual([1500, 1500]);
    expect(FLEX_LABEL_LIMIT).toBe(40);
    expect([QUICK_REPLY_LIMIT, MESSAGES_QUICK_REPLY_ITEM_LIMIT]).toEqual([
      13, 13,
    ]);
    expect([
      CARD_QUICK_REPLY_LABEL_LIMIT,
      MESSAGES_QUICK_REPLY_LABEL_LIMIT,
    ]).toEqual([20, 20]);
    expect(DISPLAY_TEXT_LIMIT).toBe(300);
    expect(CARD_URI_ACTION_LIMIT).toBe(1000);
    expect(FLEX_IMAGE_URL_LIMIT).toBe(2000);
  });

  it("encode URLs with media.ts's encoder, not a copy of it", () => {
    expect(encodeLineUrl).toBe(mediaEncodeLineUrl);
  });
});

describe("encodeLinkUri", () => {
  it("percent-encodes Thai and spaces and punycodes a Thai host", () => {
    expect(
      encodeLinkUri(`https://example.com/${THAI_PATH}?q=Good morning`)
    ).toBe(`https://example.com/${THAI_PATH_ENCODED}?q=Good%20morning`);
    expect(encodeLinkUri("https://ตัวอย่าง.ไทย/")).toMatch(PUNYCODE_ORIGIN);
  });

  it.each([
    ["spaces", "tel:+66 2 123 4567", "tel:+6621234567"],
    ["a tab and a no-break space", "tel:+66\t2 123 4567", "tel:+6621234567"],
    [
      "leading whitespace and an upper-case scheme",
      "  TEL:+66 2 123 4567",
      "tel:+6621234567",
    ],
    [
      "the visual separators RFC 3966 allows",
      "tel:+66-2-123-4567",
      "tel:+66-2-123-4567",
    ],
  ])(
    "drops the whitespace written in a tel: number: %s",
    (_name, uri, expected) => {
      expect(encodeLinkUri(uri)).toBe(expected);
    }
  );

  it("keeps a bare origin as written, the way encodeLineUrl does", () => {
    expect(encodeLinkUri("https://example.com")).toBe("https://example.com");
    expect(encodeLinkUri("https://example.com/")).toBe("https://example.com/");
  });

  it("leaves whitespace in other opaque URIs for the caller to refuse", () => {
    expect(encodeLinkUri("line:some path")).toBe("line:some path");
  });

  it.each([
    ["a relative path", "/docs"],
    ["text", "not a url"],
    ["nothing", ""],
  ])("returns undefined for %s", (_name, value) => {
    expect(encodeLinkUri(value)).toBeUndefined();
  });
});

describe("toActionUri", () => {
  it.each([
    ["https", "https://example.com/a"],
    ["http", "http://example.com/a"],
    ["line", "line://ti/p/@linedevelopers"],
    ["tel", "tel:+6621234567"],
  ])("opens %s links", (_scheme, uri) => {
    expect(toActionUri(uri)).toBe(uri);
  });

  it.each([
    ["mailto", "mailto:help@example.com"],
    ["javascript", "javascript:alert(1)"],
    ["ftp", "ftp://example.com/file"],
    ["data", "data:text/plain,hi"],
    ["file", "file:///etc/hosts"],
  ])("refuses %s links, which LINE does not open", (_scheme, uri) => {
    expect(toActionUri(uri)).toBeUndefined();
  });

  it("applies the 1000-character limit to the encoded form", () => {
    expect(toActionUri(linkOf(1000))).toBe(linkOf(1000));
    expect(toActionUri(linkOf(1001))).toBeUndefined();
    // 110 Thai characters: 130 raw, 1010 once encoded.
    const thai = `https://example.com/${"ก".repeat(110)}`;
    expect(thai.length).toBeLessThan(URI_ACTION_LIMIT);
    expect(toActionUri(thai)).toBeUndefined();
  });

  it("refuses whitespace left after encoding, which no valid URI contains", () => {
    expect(toActionUri("line:some path")).toBeUndefined();
  });
});

describe("toFlexImageUrl", () => {
  it.each([
    ["a PNG", "https://example.com/a.png"],
    ["a JPEG with a query", "https://example.com/a.jpeg?v=2"],
    ["an upper-case extension", "https://example.com/A.PNG"],
    ["an extensionless URL", "https://example.com/render/123"],
    [
      "another format named only in the query",
      "https://example.com/a.png?as=.gif",
    ],
  ])("shows %s", (_name, url) => {
    expect(toFlexImageUrl(url)).toBe(url);
  });

  it.each([
    "avif",
    "bmp",
    "gif",
    "heic",
    "ico",
    "svg",
    "tif",
    "tiff",
    "webp",
    "GIF",
  ])("refuses a .%s path, which Flex cannot show", (extension) => {
    expect(
      toFlexImageUrl(`https://example.com/a.${extension}`)
    ).toBeUndefined();
  });

  it("needs HTTPS", () => {
    expect(toFlexImageUrl("http://example.com/a.png")).toBeUndefined();
    expect(toFlexImageUrl("data:image/png;base64,AAAA")).toBeUndefined();
  });

  it("applies the 2000-character limit to the encoded form", () => {
    expect(toFlexImageUrl(imageOf(2000))).toBe(imageOf(2000));
    expect(toFlexImageUrl(imageOf(2001))).toBeUndefined();
    expect(
      toFlexImageUrl(`https://example.com/รูป/${"ก".repeat(300)}.png`)
    ).toBeUndefined();
    expect(toFlexImageUrl("https://example.com/รูป.png")).toBe(
      "https://example.com/%E0%B8%A3%E0%B8%B9%E0%B8%9B.png"
    );
  });
});

// ---------------------------------------------------------------------------
// Cards, rich answers, and native messages agree
// ---------------------------------------------------------------------------

describe("cards, rich answers, and native messages enforce the same rules", () => {
  /** One shared limit, as each module applies it. */
  interface SharedLimit {
    /** What a card emits for an input `over` the limit: a length or a count. */
    card: (over: number) => Promise<number>;
    /** LINE's documented limit. */
    limit: number;
    /** Build a native message holding `size`; throws when LINE would refuse it. */
    native: (size: number) => unknown;
    /** What a rich answer emits for an input `over` the limit, where it applies one. */
    rich?: (over: number) => number;
  }

  const bubble = (component: LineFlexComponent): LineFlexBubble => ({
    body: { contents: [component], layout: "vertical", type: "box" },
    type: "bubble",
  });

  /** The action of the first footer button of a card. */
  const footerAction = async (element: CardElement) => {
    const { message } = await renderCard(element);
    const [first] = (message.contents as LineFlexBubble).footer?.contents ?? [];
    return (first?.action ?? {}) as Record<string, unknown>;
  };

  const SHARED_LIMITS: Record<string, SharedLimit> = {
    "a Flex button label": {
      card: async (over) =>
        String(
          (await footerAction(card([actions(button("a", text(over)))]))).label
        ).length,
      limit: 40,
      native: (size) =>
        lineFlex(
          "Alt",
          bubble({ action: postbackAction(text(size), "d"), type: "button" })
        ),
      rich: (over) => {
        const [first] = componentsOf(
          markdownToFlex(`See [${text(over)}](https://example.com/a) today`)[0]
        ).filter((component) => component.type === "button");
        return String((first?.action as LineUriAction | undefined)?.label)
          .length;
      },
    },
    "a quick reply label": {
      card: async (over) => {
        const buttons = [1, 2, 3, 4].map((n) => button(`b${n}`, `B${n}`));
        const { quickReplies } = await renderCard(
          card([actions(...buttons, button("more", text(over)))])
        );
        return (quickReplies[0]?.action.label ?? "").length;
      },
      limit: 20,
      native: (size) =>
        withQuickReplies(lineText("Hi"), [postbackAction(text(size), "d")]),
    },
    "the quick reply buttons of a message": {
      card: async (over) => {
        const buttons = Array.from({ length: 4 + over }, (_, n) =>
          button(`b${n}`, `B${n}`)
        );
        const { quickReplies } = await renderCard(card([actions(...buttons)]));
        return quickReplies.length;
      },
      limit: 13,
      native: (size) =>
        withQuickReplies(
          lineText("Hi"),
          Array.from({ length: size }, (_, n) => postbackAction(`B${n}`, "d"))
        ),
    },
    "a postback's displayText": {
      card: async (over) =>
        String(
          (await footerAction(card([actions(button("a", text(over)))])))
            .displayText
        ).length,
      limit: 300,
      native: (size) => postbackAction("Go", "d", { displayText: text(size) }),
    },
    "a Flex message's altText": {
      card: async (over) =>
        (await renderCard(card([]), text(over))).message.altText.length,
      limit: 1500,
      native: (size) =>
        lineFlex(text(size), bubble({ text: "Hi", type: "text" })),
      rich: (over) =>
        markdownToFlex("Hi", { altText: text(over) })[0]?.altText.length ?? 0,
    },
  };

  it.each(Object.entries(SHARED_LIMITS))(
    "%s stops at the same limit in each",
    async (_name, { card: fromCard, limit, native, rich }) => {
      // Cards and rich answers clamp what they emit to exactly the limit…
      expect(await fromCard(limit * 2)).toBe(limit);
      if (rich) {
        expect(rich(limit * 2)).toBe(limit);
      }
      // …which is exactly what native messages accept.
      expect(accepts(() => native(limit))).toBe(true);
      expect(accepts(() => native(limit + 1))).toBe(false);
    }
  );

  it.each([
    ["an https URL", "https://example.com/docs", "https://example.com/docs"],
    ["an http URL", "http://example.com/", "http://example.com/"],
    [
      "a bare origin, kept as written",
      "https://example.com",
      "https://example.com",
    ],
    [
      "a line URI",
      "line://ti/p/@linedevelopers",
      "line://ti/p/@linedevelopers",
    ],
    ["a tel URI", "tel:+6621234567", "tel:+6621234567"],
    ["a tel URI written with spaces", "tel:+66 2 123 4567", "tel:+6621234567"],
    [
      "a Thai path",
      `https://example.com/${THAI_PATH}`,
      `https://example.com/${THAI_PATH_ENCODED}`,
    ],
    ["exactly 1000 characters", linkOf(1000), linkOf(1000)],
    ["1001 characters", linkOf(1001), undefined],
    [
      "Thai that fits 1000 raw but not once encoded",
      `https://example.com/${"ก".repeat(200)}`,
      undefined,
    ],
    ["a line URI with a space in it", "line:some path", undefined],
    ["a mailto link", "mailto:help@example.com", undefined],
    ["a javascript link", "javascript:alert(1)", undefined],
    ["an ftp link", "ftp://example.com/file", undefined],
    ["a relative path", "/docs", undefined],
  ])(
    "a link to %s opens the same URI everywhere, or nowhere",
    async (_name, url, expected) => {
      expect(toActionUri(url)).toBe(expected);
      expect(await cardLinkUri(url)).toBe(expected);
      expect(richLinkUri(url)).toBe(expected);
      expect(builderLinkUri(url)).toBe(expected);
    }
  );

  it.each([
    [
      "an https PNG",
      "https://example.com/a.png",
      "https://example.com/a.png",
      true,
    ],
    [
      "an https JPEG with a query",
      "https://example.com/a.jpg?v=2",
      "https://example.com/a.jpg?v=2",
      true,
    ],
    [
      "an extensionless https URL",
      "https://example.com/render/1",
      "https://example.com/render/1",
      true,
    ],
    [
      "a Thai path",
      "https://example.com/รูป.png",
      "https://example.com/%E0%B8%A3%E0%B8%B9%E0%B8%9B.png",
      true,
    ],
    ["exactly 2000 characters", imageOf(2000), imageOf(2000), true],
    ["2001 characters", imageOf(2001), undefined, false],
    [
      "Thai that fits 2000 raw but not once encoded",
      `https://example.com/${"ก".repeat(700)}.png`,
      undefined,
      false,
    ],
    ["plain http", "http://example.com/a.png", undefined, false],
    ["a data URL", "data:image/png;base64,AAAA", undefined, false],
    ["a GIF", "https://example.com/a.gif", undefined, true],
    ["a WebP", "https://example.com/a.webp?v=2", undefined, true],
  ])(
    "an image at %s shows the same way in cards and rich answers",
    async (_name, url, flexUrl, fetchable) => {
      expect(toFlexImageUrl(url)).toBe(flexUrl);
      expect(await cardHeroUrl(url)).toBe(flexUrl);
      expect(richImageUrl(url)).toBe(flexUrl);
      // An image message enforces the same HTTPS and length rules. JPEG or PNG
      // is a rendering choice of Flex output, so it leaves the format to LINE.
      expect(accepts(() => lineImage(url))).toBe(fetchable);
    }
  );

  it("cards and rich answers only emit what validateLineMessage accepts", async () => {
    const long = "ดูรายละเอียดโปรโมชั่นเพิ่มเติม".repeat(3);
    const { message, quickReplies } = await renderCard(
      card(
        [
          {
            content: `**ยอดรวม** ดู [${long}](https://example.com/${THAI_PATH})`,
            type: "text",
          },
          { label: long, type: "link", url: "tel:+66 2 123 4567" },
          actions(
            ...Array.from({ length: 30 }, (_, n) =>
              button(`b${n}`, `${long}${n}`)
            ),
            { id: "due", label: long, type: "date_input" },
            {
              label: long,
              type: "link-button",
              url: `https://example.com/${THAI_PATH}`,
            }
          ),
        ],
        { imageUrl: "https://example.com/รูป.png", title: long }
      ),
      long.repeat(40)
    );
    expect(quickReplies).toHaveLength(QUICK_REPLY_ITEM_LIMIT);
    expect(() =>
      validateLineMessage({ ...message, quickReply: { items: quickReplies } })
    ).not.toThrow();

    const answers = markdownToFlex(
      `# ${long}\n\n${long} [${long}](https://example.com/${THAI_PATH}) ![${long}](https://example.com/รูป.png)\n\n[โทร](<tel:+66 2 123 4567>)`,
      { altText: long.repeat(40) }
    );
    expect(answers.length).toBeGreaterThan(0);
    for (const answer of answers) {
      expect(() => validateLineMessage(answer)).not.toThrow();
    }
  });
});
