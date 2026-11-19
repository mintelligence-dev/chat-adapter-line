import { ValidationError } from "@chat-adapter/shared";
import { createMockState } from "@chat-adapter/tests";
import type { CardChild, CardElement } from "chat";
import { Card, CardText, Section } from "chat";
import { jsx, jsxs, toCardElement } from "chat/jsx-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALT_TEXT_LIMIT,
  COLOR_DANGER,
  cardToFlex,
  collectActions,
  DISPLAY_TEXT_LIMIT,
  FOOTER_BUTTON_LIMIT,
  QUICK_REPLY_LABEL_LIMIT,
  QUICK_REPLY_LIMIT,
  truncate,
  URI_ACTION_LIMIT,
} from "../format/cards";
import {
  COLOR_LINK,
  COLOR_MUTED,
  FLEX_ACTION_LABEL_LIMIT,
  FLEX_BUBBLE_BYTES_LIMIT,
  flexByteSize,
} from "../format/flex";
import { markdownToLineText } from "../format/markdown";
import { COLOR_INLINE_CODE } from "../format/rich";
import {
  decodePostbackData,
  PARKED_PAYLOAD_TTL_MS,
  POSTBACK_DATA_LIMIT,
} from "../postback";
import type { LineFlexMessage, LineQuickReplyItem } from "../types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Flex nodes are plain JSON; these helpers keep assertions readable. */
type Node = Record<string, unknown>;

const bubbleOf = (message: LineFlexMessage) => message.contents as Node;
const bodyOf = (message: LineFlexMessage) =>
  (bubbleOf(message).body as Node).contents as Node[];
const footerOf = (message: LineFlexMessage) =>
  ((bubbleOf(message).footer as Node | undefined)?.contents ?? []) as Node[];

/** The action a footer component or quick reply carries. */
const actionOf = (node: Node | LineQuickReplyItem | undefined) =>
  (node?.action ?? {}) as Node;

/** Every string a reader would see in a subtree: texts and spans. */
function textsIn(node: unknown): string[] {
  if (Array.isArray(node)) {
    return node.flatMap(textsIn);
  }
  if (typeof node !== "object" || node === null) {
    return [];
  }
  const { contents, text } = node as Node;
  // A rich text's own `text` is a placeholder; its spans are the content.
  const own =
    typeof text === "string" && !Array.isArray(contents) ? [text] : [];
  return [...own, ...textsIn(contents ?? [])];
}

/** Build a card; children may include runtime-only shapes such as modal inputs. */
const card = (children: unknown[], extra: Partial<CardElement> = {}) =>
  ({ children, type: "card", ...extra }) as CardElement;

/** An `Actions` row; JSX does not validate its children, so neither do we. */
const actions = (...children: unknown[]) =>
  ({ children, type: "actions" }) as unknown as CardChild;

const button = (id: string, label: string, extra: Node = {}) => ({
  id,
  label,
  type: "button",
  ...extra,
});

const render = (element: CardElement, altText = "fallback") =>
  cardToFlex(element, { altText, state: createMockState() });

/** Thai combining vowels and tone marks: they never start a character. */
const THAI_COMBINING = /[ัิ-ฺ็-๎]/;

/**
 * "View promotion details": 30 UTF-16 units of Thai, which fits a Flex label
 * (40) but not a quick reply label (20). Unit 19 is a tone mark, so a naive
 * cut at the quick reply budget would strand it from its consonant.
 */
const THAI_LABEL = "ดูรายละเอียดโปรโมชั่นเพิ่มเติม";

/** A 2,000-unit Thai value: far past the 300-character postback budget. */
const THAI_2000 = "สวัสดีครับ".repeat(200);

/** An https PNG URL of the given length. */
const imageUrl = (length: number, index = 0) => {
  const prefix = `https://example.com/${index}/`;
  return `${prefix}${"a".repeat(length - prefix.length - 4)}.png`;
};

/** A postback `data` that points at a payload parked in state. */
const PARKED_REF = /^chat-ref:/;

/** The state key a parked postback payload lives under. */
const PARKED_KEY = /^line:postback:/;

// Warnings, matched from their start: one per element LINE cannot show as written.
const HERO_NOT_FLEX_IMAGE =
  /^Hero image ".*" omitted: Flex only shows JPEG and PNG images served over HTTPS/;
const HERO_HTTP_OMITTED =
  /^Hero image "http:\/\/example.com\/hero.png" omitted/;
const IMAGE_AS_LINK =
  /^Image ".*" shown as a link: Flex only shows JPEG and PNG/;
const IMAGE_HTTP_AS_LINK =
  /^Image "http:\/\/example.com\/a.png" shown as a link/;
const IMAGE_OMITTED = /^Image ".*" omitted/;
const LINK_DOCS_AS_TEXT = /^Link "Docs" shown as plain text: LINE only opens/;
const LINK_BAD_AS_TEXT = /^Link "Bad" shown as plain text/;
const LINK_BUTTON_RUN_AS_TEXT = /^Link button "Run" shown as text/;
const LINK_BUTTON_RUN_UNOPENABLE =
  /^Link button "Run" shown as text: LINE only opens/;
const BUTTON_OFF_DISABLED = /^Button "Off" is disabled/;
const BUTTON_EDIT_MODAL = /^Button "Edit" opens a modal/;
const INPUT_NAME_PROMPT = /^Input "Name" shown as a prompt/;
const SELECT_PLAN_QUICK_REPLIES = /^Select "Plan" offered as quick replies/;
const STILL_OVERSIZED =
  /^Card is \d+ bytes even after degrading, over LINE's 30720-byte bubble limit; send it as text\.$/;

const fetchMock = vi.fn();

beforeEach(() => {
  // Card conversion is pure apart from state; it must never hit the network.
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  const calls = fetchMock.mock.calls.length;
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  if (calls > 0) {
    throw new Error(`Card conversion called fetch ${calls} time(s)`);
  }
});

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

describe("limits", () => {
  it("match LINE's documented limits", () => {
    expect(ALT_TEXT_LIMIT).toBe(1500);
    expect(QUICK_REPLY_LIMIT).toBe(13);
    expect(QUICK_REPLY_LABEL_LIMIT).toBe(20);
    expect(FLEX_ACTION_LABEL_LIMIT).toBe(40);
    expect(DISPLAY_TEXT_LIMIT).toBe(300);
    expect(URI_ACTION_LIMIT).toBe(1000);
    expect(FOOTER_BUTTON_LIMIT).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// Card frame
// ---------------------------------------------------------------------------

describe("cardToFlex frame", () => {
  it("renders a bold large title, a muted subtitle, and text into the body", async () => {
    const { message } = await render(
      card([{ content: "Body copy", type: "text" }], {
        subtitle: "Subtitle",
        title: "Title",
      })
    );

    expect(message.type).toBe("flex");
    expect(bubbleOf(message).type).toBe("bubble");
    expect(bodyOf(message).map((node) => node.text)).toEqual([
      "Title",
      "Subtitle",
      "Body copy",
    ]);
    expect(bodyOf(message)[0]).toMatchObject({ size: "lg", weight: "bold" });
    expect(bodyOf(message)[1]).toMatchObject({ color: COLOR_MUTED });
  });

  it("converts emoji placeholders to Unicode", async () => {
    const { message } = await render(
      card([{ content: "Thanks {{emoji:thumbs_up}}", type: "text" }], {
        title: "{{emoji:wave}} Hello",
      }),
      "{{emoji:wave}} Hello"
    );

    expect(textsIn(bodyOf(message))).toEqual(["👋 Hello", "Thanks 👍"]);
    expect(message.altText).toBe("👋 Hello");
  });

  it("promotes an https card image to a cover hero", async () => {
    const { message, warnings } = await render(
      card([], {
        imageUrl: "https://example.com/hero.png",
        title: "With image",
      })
    );

    expect(bubbleOf(message).hero).toEqual({
      aspectMode: "cover",
      aspectRatio: "20:13",
      size: "full",
      type: "image",
      url: "https://example.com/hero.png",
    });
    expect(warnings).toEqual([]);
  });

  it.each([
    ["plain http", "http://example.com/hero.png"],
    ["a GIF", "https://example.com/hero.gif"],
    ["a WebP image", "https://example.com/hero.webp?v=2"],
    ["a data URL", "data:image/png;base64,AAAA"],
    ["an unparseable URL", "not a url"],
    ["a URL over 2000 characters", imageUrl(2001)],
  ])("drops a hero that is %s, with a warning", async (_, url) => {
    const { message, warnings } = await render(card([], { imageUrl: url }));

    expect(bubbleOf(message).hero).toBeUndefined();
    expect(warnings).toEqual([expect.stringMatching(HERO_NOT_FLEX_IMAGE)]);
  });

  it("percent-encodes a Thai hero URL, as LINE requires", async () => {
    const { message } = await render(
      card([], { imageUrl: "https://example.com/รูป/ปก.png" })
    );

    expect((bubbleOf(message).hero as Node).url).toBe(
      "https://example.com/%E0%B8%A3%E0%B8%B9%E0%B8%9B/%E0%B8%9B%E0%B8%81.png"
    );
  });

  it("measures the hero URL limit on the encoded form", async () => {
    // 700 Thai characters fit 2000 raw but become 6,300 once encoded.
    const { message, warnings } = await render(
      card([], { imageUrl: `https://example.com/${"ก".repeat(700)}.png` })
    );

    expect(bubbleOf(message).hero).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });

  it("widens a full-width card to LINE's widest bubble", async () => {
    const wide = await render(card([], { width: "full" }));
    const normal = await render(card([], { width: "default" }));

    expect(bubbleOf(wide.message).size).toBe("giga");
    expect(bubbleOf(normal.message)).not.toHaveProperty("size");
  });

  it("uses the caller's alt text, truncated to LINE's limit", async () => {
    const { message } = await render(
      card([], { title: "Long" }),
      "a".repeat(ALT_TEXT_LIMIT * 2)
    );

    expect(message.altText.length).toBe(ALT_TEXT_LIMIT);
    expect(message.altText.endsWith("…")).toBe(true);
  });

  it("falls back to the title, then the subtitle, then a placeholder for blank alt text", async () => {
    const titled = await render(
      card([], { subtitle: "Sub", title: "Title" }),
      " "
    );
    const subtitled = await render(card([], { subtitle: "Sub" }), "");
    const bare = await render(card([]), "");

    expect(titled.message.altText).toBe("Title");
    expect(subtitled.message.altText).toBe("Sub");
    expect(bare.message.altText).toBe("Card");
  });

  it("never emits an empty body, which LINE rejects", async () => {
    const { message } = await render(card([]));

    expect(bodyOf(message)).toHaveLength(1);
    expect(bubbleOf(message)).not.toHaveProperty("footer");
  });

  it("reports no warnings for a card LINE can show as written", async () => {
    const { quickReplies, warnings } = await render(
      card(
        [
          { content: "Hello", type: "text" },
          { type: "divider" },
          { url: "https://example.com/a.jpg", type: "image" },
          {
            children: [{ label: "Plan", type: "field", value: "Pro" }],
            type: "fields",
          },
          { headers: ["A", "B"], rows: [["1", "2"]], type: "table" },
          { label: "Docs", type: "link", url: "https://example.com/docs" },
          actions(button("ok", "OK"), {
            label: "Open",
            type: "link-button",
            url: "https://example.com",
          }),
        ],
        { imageUrl: "https://example.com/hero.jpg", subtitle: "s", title: "t" }
      )
    );

    expect(warnings).toEqual([]);
    expect(quickReplies).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Body elements, one per card element type
// ---------------------------------------------------------------------------

describe("cardToFlex body elements", () => {
  it("styles text as plain, bold, or muted", async () => {
    const { message } = await render(
      card([
        { content: "Plain", style: "plain", type: "text" },
        { content: "Bold", style: "bold", type: "text" },
        { content: "Muted", style: "muted", type: "text" },
      ])
    );

    const [plain, bold, muted] = bodyOf(message);
    expect(plain).toEqual({
      size: "sm",
      text: "Plain",
      type: "text",
      wrap: true,
    });
    expect(bold).toMatchObject({ text: "Bold", weight: "bold" });
    expect(bold).not.toHaveProperty("color");
    expect(muted).toMatchObject({ color: COLOR_MUTED, text: "Muted" });
    expect(muted).not.toHaveProperty("weight");
  });

  it("shows an https image child whole, with `fit`", async () => {
    const { message } = await render(
      card([{ alt: "Chart", type: "image", url: "https://example.com/a.png" }])
    );

    expect(bodyOf(message)[0]).toEqual({
      aspectMode: "fit",
      aspectRatio: "20:13",
      size: "full",
      type: "image",
      url: "https://example.com/a.png",
    });
  });

  it.each([
    ["plain http", "http://example.com/a.png"],
    ["a GIF", "https://example.com/a.gif"],
  ])(
    "links to an image child that is %s, labelled with its alt text",
    async (_, url) => {
      const { message, warnings } = await render(
        card([{ alt: "Floor plan", type: "image", url }])
      );

      expect(bodyOf(message)[0]).toMatchObject({
        action: { type: "uri", uri: url },
        color: COLOR_LINK,
        text: "Floor plan",
      });
      expect(warnings).toEqual([expect.stringMatching(IMAGE_AS_LINK)]);
    }
  );

  it("labels an image link with its URL when it has no alt text", async () => {
    const url = "http://example.com/a.png";
    const { message } = await render(card([{ type: "image", url }]));

    expect(bodyOf(message)[0]).toMatchObject({ text: url });
  });

  it.each([
    ["a data URL", "data:image/png;base64,AAAA"],
    ["an https URL too long to open", imageUrl(2001)],
  ])("omits an image child that is %s, with a warning", async (_, url) => {
    const { message, warnings } = await render(
      card([
        { type: "image", url },
        { content: "After", type: "text" },
      ])
    );

    expect(textsIn(bodyOf(message))).toEqual(["After"]);
    expect(bodyOf(message).some((node) => node.type === "image")).toBe(false);
    expect(warnings).toEqual([expect.stringMatching(IMAGE_OMITTED)]);
  });

  it("maps dividers to separators", async () => {
    const { message } = await render(card([{ type: "divider" }]));

    expect(bodyOf(message)[0]).toMatchObject({ type: "separator" });
  });

  it("keeps links clickable via a text action", async () => {
    const { message } = await render(
      card([{ label: "Docs", type: "link", url: "https://example.com/docs" }])
    );

    expect(bodyOf(message)[0]).toEqual({
      action: { label: "Docs", type: "uri", uri: "https://example.com/docs" },
      color: COLOR_LINK,
      decoration: "underline",
      size: "sm",
      text: "Docs",
      type: "text",
      wrap: true,
    });
  });

  it("percent-encodes Thai and spaces in a link URL", async () => {
    const { message } = await render(
      card([
        {
          label: "ค้นหา",
          type: "link",
          url: "https://example.com/ค้นหา?q=Good morning",
        },
      ])
    );

    expect(actionOf(bodyOf(message)[0]).uri).toBe(
      "https://example.com/%E0%B8%84%E0%B9%89%E0%B8%99%E0%B8%AB%E0%B8%B2?q=Good%20morning"
    );
  });

  it.each([
    ["tel", "tel:+66-2-123-4567"],
    ["line", "line://ti/p/@linedevelopers"],
    ["http", "http://example.com/"],
  ])("opens %s links", async (_, url) => {
    const { message, warnings } = await render(
      card([{ label: "Go", type: "link", url }])
    );

    expect(actionOf(bodyOf(message)[0])).toMatchObject({
      type: "uri",
      uri: url,
    });
    expect(warnings).toEqual([]);
  });

  it.each([
    ["a scheme LINE cannot open", "javascript:alert(1)"],
    ["a URL over 1000 characters", `https://example.com/${"a".repeat(1000)}`],
    [
      "a Thai URL over 1000 characters once encoded",
      `https://example.com/${"ก".repeat(200)}`,
    ],
  ])("shows a link with %s as plain text", async (_, url) => {
    const { message, warnings } = await render(
      card([{ label: "Docs", type: "link", url }])
    );

    expect(bodyOf(message)[0]).toEqual({
      size: "sm",
      text: `Docs (${url})`,
      type: "text",
      wrap: true,
    });
    expect(warnings).toEqual([expect.stringMatching(LINK_DOCS_AS_TEXT)]);
  });

  it("renders fields as two-column rows: muted label, value", async () => {
    const { message } = await render(
      card([
        {
          children: [
            { label: "Plan", type: "field", value: "Pro" },
            { label: "Seats", type: "field", value: "12" },
          ],
          type: "fields",
        },
      ])
    );

    const [fields] = bodyOf(message);
    expect(fields).toMatchObject({ layout: "vertical", type: "box" });
    const rows = (fields as Node).contents as Node[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({
      contents: [
        {
          color: COLOR_MUTED,
          flex: 2,
          size: "sm",
          text: "Plan",
          type: "text",
          wrap: true,
        },
        { flex: 5, size: "sm", text: "Pro", type: "text", wrap: true },
      ],
      layout: "baseline",
      spacing: "sm",
      type: "box",
    });
    expect(textsIn(rows[1])).toEqual(["Seats", "12"]);
  });

  it("renders nothing for an empty fields element", async () => {
    const { message, warnings } = await render(
      card([
        { children: [], type: "fields" },
        { content: "x", type: "text" },
      ])
    );

    expect(textsIn(bodyOf(message))).toEqual(["x"]);
    expect(warnings).toEqual([]);
  });

  it("renders a table as a Flex grid with a bold header row", async () => {
    const { message } = await render(
      card([
        {
          caption: "Revenue by region",
          headers: ["Region", "Revenue"],
          rows: [
            ["APAC", "120"],
            ["EMEA", "98"],
          ],
          type: "table",
        },
      ])
    );

    const [caption, grid] = bodyOf(message);
    expect(caption).toMatchObject({
      text: "Revenue by region",
      weight: "bold",
    });
    expect(grid).toMatchObject({ layout: "vertical", type: "box" });

    const rows = ((grid as Node).contents as Node[]).filter(
      (node) => node.type === "box"
    );
    expect(rows.map((row) => row.layout)).toEqual([
      "horizontal",
      "horizontal",
      "horizontal",
    ]);
    expect(rows.map(textsIn)).toEqual([
      ["Region", "Revenue"],
      ["APAC", "120"],
      ["EMEA", "98"],
    ]);
    expect((rows[0]?.contents as Node[] | undefined)?.[0]).toMatchObject({
      weight: "bold",
    });
    expect((rows[1]?.contents as Node[] | undefined)?.[0]).not.toHaveProperty(
      "weight"
    );
    expect(
      ((grid as Node).contents as Node[]).filter(
        (node) => node.type === "separator"
      )
    ).toHaveLength(2);
  });

  it("applies column alignment and relative widths to the grid", async () => {
    const { message } = await render(
      card([
        {
          align: ["left", "right", "center"],
          headers: ["Item", "Qty", "Note"],
          rows: [["Tea", "2", "hot"]],
          type: "table",
          widths: [3, 1, 0],
        },
      ])
    );

    const grid = bodyOf(message)[0] as Node;
    const row = ((grid.contents as Node[]).at(-1) as Node).contents as Node[];
    expect(row[0]).not.toHaveProperty("align");
    expect(row[0]).toMatchObject({ flex: 3 });
    expect(row[1]).toMatchObject({ align: "end", flex: 1 });
    // A zero weight is not a usable width; the default stays.
    expect(row[2]).toMatchObject({ align: "center", flex: 1 });
  });

  it("stacks rows of a table too wide for a phone as header: value lines", async () => {
    const headers = ["A", "B", "C", "D", "E"];
    const { message } = await render(
      card([{ headers, rows: [["1", "2", "3", "4", "5"]], type: "table" }])
    );

    expect(textsIn(bodyOf(message))).toEqual([
      "A: ",
      "1",
      "B: ",
      "2",
      "C: ",
      "3",
      "D: ",
      "4",
      "E: ",
      "5",
    ]);
  });

  it("renders a chart as its SDK text fallback, with a warning", async () => {
    const { message, warnings } = await render(
      card([
        {
          chart: {
            segments: [
              { label: "Kit Kat", value: 45 },
              { label: "Twix", value: 28 },
            ],
            type: "pie",
          },
          title: "Favorite candy",
          type: "chart",
        },
      ])
    );

    const [title, data] = bodyOf(message);
    expect(title).toMatchObject({ text: "Favorite candy", weight: "bold" });
    expect(data?.text).toEqual(expect.stringContaining("Kit Kat"));
    expect(data?.text).toEqual(expect.stringContaining("45"));
    expect(warnings).toEqual([
      'Chart "Favorite candy" rendered as text: Flex has no chart component.',
    ]);
  });

  it("renders a series chart's categories and values", async () => {
    const { message } = await render(
      card([
        {
          chart: {
            categories: ["Mon", "Tue"],
            series: [
              {
                data: [
                  { label: "Mon", value: 3 },
                  { label: "Tue", value: 7 },
                ],
                name: "Sales",
              },
            ],
            type: "bar",
          },
          title: "Weekly sales",
          type: "chart",
        },
      ])
    );

    const text = textsIn(bodyOf(message)).join("\n");
    expect(text).toContain("Weekly sales");
    expect(text).toContain("Tue");
    expect(text).toContain("7");
  });

  it("descends into nested sections", async () => {
    const { message } = await render(
      card([
        {
          children: [
            { content: "Outer", type: "text" },
            {
              children: [{ content: "Nested", type: "text" }],
              type: "section",
            },
          ],
          type: "section",
        },
      ])
    );

    expect(textsIn(bodyOf(message))).toEqual(["Outer", "Nested"]);
  });

  it("omits an element type newer than this adapter, with a warning", async () => {
    const { message, warnings } = await render(
      card([
        { type: "video", url: "https://example.com/v.mp4" },
        { content: "x", type: "text" },
      ])
    );

    expect(textsIn(bodyOf(message))).toEqual(["x"]);
    expect(warnings).toEqual(['Unsupported card element "video" omitted.']);
  });
});

// ---------------------------------------------------------------------------
// Card text is Markdown
// ---------------------------------------------------------------------------

/** Inline Markdown markers that must never reach the reader. */
const INLINE_MARKERS = /[*_~`]/;

/** Heading, emphasis, and quote markers, or a list dash starting a line. */
const BLOCK_MARKERS = /[#*>]|^-|\n-/;

describe("cardToFlex text Markdown", () => {
  const spansOf = (node: Node | undefined) => (node?.contents ?? []) as Node[];

  const spanWith = (node: Node | undefined, text: string): Node => {
    const span = spansOf(node).find((candidate) => candidate.text === text);
    if (!span) {
      throw new Error(`No span "${text}" in ${JSON.stringify(node)}`);
    }
    return span;
  };

  /** Every action in a subtree. */
  const actionsIn = (node: unknown): Node[] => {
    if (Array.isArray(node)) {
      return node.flatMap(actionsIn);
    }
    if (typeof node !== "object" || node === null) {
      return [];
    }
    const { action, contents } = node as Node;
    return [...(action ? [action as Node] : []), ...actionsIn(contents ?? [])];
  };

  it("renders **bold**, _italic_, ~~strike~~, and `code` as spans, never as markers", async () => {
    const { message, warnings } = await render(
      card([
        { content: "Total **ยอดรวม** _italic_ ~~old~~ `code`", type: "text" },
      ])
    );

    const [text] = bodyOf(message);
    expect(bodyOf(message)).toHaveLength(1);
    expect(text).toMatchObject({ size: "sm", type: "text", wrap: true });
    expect(textsIn(text)).toEqual([
      "Total ",
      "ยอดรวม",
      " ",
      "italic",
      " ",
      "old",
      " ",
      "code",
    ]);
    expect(spanWith(text, "ยอดรวม")).toMatchObject({
      size: "sm",
      weight: "bold",
    });
    expect(spanWith(text, "italic").style).toBe("italic");
    expect(spanWith(text, "old").decoration).toBe("line-through");
    expect(spanWith(text, "code").color).toBe(COLOR_INLINE_CODE);
    expect(textsIn(text).join("")).not.toMatch(INLINE_MARKERS);
    expect(warnings).toEqual([]);
  });

  it("styles Thai emphasis written inside a word", async () => {
    const { message } = await render(
      card([{ content: "**ยอดรวม**ทั้งหมด 1,250 บาท *ด่วน*ครับ", type: "text" }])
    );

    const [text] = bodyOf(message);
    expect(textsIn(text)).toEqual(["ยอดรวม", "ทั้งหมด 1,250 บาท ", "ด่วน", "ครับ"]);
    expect(spanWith(text, "ยอดรวม").weight).toBe("bold");
    expect(spanWith(text, "ด่วน").style).toBe("italic");
    expect(spanWith(text, "ครับ")).not.toHaveProperty("weight");
  });

  it.each([
    ["bold", "**ยอดรวม** 1,250 บาท"],
    ["italic", "Ships _today_ only"],
    ["single- and double-tilde strikethrough", "~was~ ~~199~~ now 149"],
    ["inline code", "Use code `THAI50` at checkout"],
    ["bold italic", "***สำคัญ*** อ่านก่อน"],
    ["emoji placeholders", "Done {{emoji:thumbs_up}} **ขอบคุณ**"],
    ["escaped markers", "Rate: 5 \\* 3 \\*\\*not bold\\*\\*"],
    ["underscores inside words", "Field snake_case_name stays"],
    ["soft line breaks", "**บรรทัดแรก**\nบรรทัดที่สอง"],
  ])("reads %s the way the text fallback does", async (_name, content) => {
    const { message } = await render(card([{ content, type: "text" }]));

    expect(bodyOf(message)).toHaveLength(1);
    expect(textsIn(bodyOf(message)).join("")).toBe(markdownToLineText(content));
  });

  it("keeps the bold and muted text styles across every span", async () => {
    const { message } = await render(
      card([
        { content: "Pay **now** or _later_", style: "bold", type: "text" },
        { content: "Due **today**, ref `A-1`", style: "muted", type: "text" },
      ])
    );

    const [bold, muted] = bodyOf(message);
    expect(bold).toMatchObject({ size: "sm", weight: "bold" });
    for (const span of spansOf(bold)) {
      expect(span.weight).toBe("bold");
    }
    expect(spanWith(bold, "later").style).toBe("italic");

    expect(muted).toMatchObject({ color: COLOR_MUTED, size: "sm" });
    expect(muted).not.toHaveProperty("weight");
    expect(spanWith(muted, "Due ").color).toBe(COLOR_MUTED);
    expect(spanWith(muted, "today")).toMatchObject({
      color: COLOR_MUTED,
      weight: "bold",
    });
    // Inline code keeps its own color, as in rich answers.
    expect(spanWith(muted, "A-1").color).toBe(COLOR_INLINE_CODE);
  });

  it("renders headings, lists, and quotes without their markers", async () => {
    const content = "## สรุป\n\n- **ราคา** 120 บาท\n- จัดส่งฟรี\n\n> หมายเหตุ";
    const { message } = await render(
      card([{ content, type: "text" }], { title: "Order" })
    );

    const texts = textsIn(bodyOf(message));
    expect(texts).toEqual([
      "Order",
      "สรุป",
      "•",
      "ราคา",
      " 120 บาท",
      "•",
      "จัดส่งฟรี",
      "หมายเหตุ",
    ]);
    expect(texts.join("")).not.toMatch(BLOCK_MARKERS);
    expect(bodyOf(message)[1]).toMatchObject({ text: "สรุป", weight: "bold" });
  });

  it("makes a link in card text tappable with a button under its paragraph", async () => {
    const { message } = await render(
      card([
        {
          content: "อ่าน [เงื่อนไข](https://example.com/terms) ก่อนชำระ",
          type: "text",
        },
      ])
    );

    const [block] = bodyOf(message);
    expect(textsIn(block)).toEqual(["อ่าน ", "เงื่อนไข", " ก่อนชำระ"]);
    expect(actionsIn(block)).toEqual([
      { label: "เงื่อนไข", type: "uri", uri: "https://example.com/terms" },
    ]);
  });

  it("renders blank text as nothing, like blank JSX text", async () => {
    const { message } = await render(
      card([
        { content: "   ", type: "text" },
        { content: "Shown", type: "text" },
      ])
    );

    expect(textsIn(bodyOf(message))).toEqual(["Shown"]);
  });
});

// ---------------------------------------------------------------------------
// Buttons and the footer
// ---------------------------------------------------------------------------

describe("cardToFlex buttons", () => {
  it("renders a button as a footer postback action that decodes back", async () => {
    const state = createMockState();
    const { message } = await cardToFlex(
      card([actions(button("approve", "Approve", { value: "req-1" }))], {
        title: "Request",
      }),
      { altText: "Request", state }
    );

    const footer = footerOf(message);
    expect(footer).toHaveLength(1);
    expect(footer[0]).toMatchObject({ height: "sm", type: "button" });
    const action = actionOf(footer[0]);
    expect(action).toMatchObject({
      displayText: "Approve",
      label: "Approve",
      type: "postback",
    });
    expect(await decodePostbackData(action.data as string, state)).toEqual({
      actionId: "approve",
      value: "req-1",
    });
  });

  it("maps primary to primary, danger to red primary, and the rest to secondary", async () => {
    const { message } = await render(
      card([
        actions(
          button("a", "Go", { style: "primary" }),
          button("b", "Delete", { style: "danger" }),
          button("c", "Later", { style: "default" }),
          button("d", "Cancel")
        ),
      ])
    );

    const footer = footerOf(message);
    expect(footer[0]?.style).toBe("primary");
    expect(footer[0]).not.toHaveProperty("color");
    expect(footer[1]).toMatchObject({ color: COLOR_DANGER, style: "primary" });
    expect(footer[2]?.style).toBe("secondary");
    expect(footer[3]?.style).toBe("secondary");
  });

  it("renders a link button as a URI action, not a postback", async () => {
    const { message } = await render(
      card([
        actions({
          label: "Open",
          style: "danger",
          type: "link-button",
          url: "https://example.com",
        }),
      ])
    );

    // A bare origin is kept as written, as every builder keeps it.
    expect(footerOf(message)[0]).toMatchObject({
      action: { label: "Open", type: "uri", uri: "https://example.com" },
      color: COLOR_DANGER,
      style: "primary",
    });
  });

  it("shows a link button LINE cannot open as body text, once, with a warning", async () => {
    const { message, quickReplies, warnings } = await render(
      card([
        actions({
          label: "Run",
          type: "link-button",
          url: "javascript:alert(1)",
        }),
      ])
    );

    expect(footerOf(message)).toHaveLength(0);
    expect(quickReplies).toHaveLength(0);
    expect(textsIn(bodyOf(message))).toEqual(["Run (javascript:alert(1))"]);
    expect(warnings).toEqual([
      expect.stringMatching(LINK_BUTTON_RUN_UNOPENABLE),
    ]);
  });

  it("keeps a link button whose Thai URL only fits raw out of the footer", async () => {
    // 200 Thai characters are 1,800 once percent-encoded.
    const url = `https://example.com/${"ก".repeat(200)}`;
    const { message } = await render(
      card([actions({ label: "Open", type: "link-button", url })])
    );

    expect(footerOf(message)).toHaveLength(0);
    expect(textsIn(bodyOf(message))).toEqual([`Open (${url})`]);
  });

  it.each([21, 30, 40])(
    "keeps a %i-character label verbatim in a Flex button",
    async (length) => {
      const label = "L".repeat(length);
      const { message } = await render(card([actions(button("a", label))]));

      expect(actionOf(footerOf(message)[0]).label).toBe(label);
    }
  );

  it("clamps a Flex button label past 40 characters", async () => {
    const { message } = await render(
      card([
        actions(
          button("a", "A very long button label that will not fit at all")
        ),
      ])
    );

    const label = actionOf(footerOf(message)[0]).label as string;
    expect(label).toHaveLength(FLEX_ACTION_LABEL_LIMIT);
    expect(label.endsWith("…")).toBe(true);
  });

  it("keeps a 30-unit Thai label verbatim in the footer", async () => {
    expect(THAI_LABEL).toHaveLength(30);
    const { message, warnings } = await render(
      card([actions(button("buy", THAI_LABEL))])
    );

    expect(actionOf(footerOf(message)[0])).toMatchObject({
      displayText: THAI_LABEL,
      label: THAI_LABEL,
    });
    expect(warnings).toEqual([]);
  });

  it("clamps a Thai quick reply label without splitting a character", async () => {
    const buttons = [
      ...Array.from({ length: FOOTER_BUTTON_LIMIT }, (_, i) =>
        button(`b${i}`, `B${i}`)
      ),
      button("buy", THAI_LABEL),
    ];
    const { quickReplies } = await render(card([actions(...buttons)]));

    const action = actionOf(quickReplies[0]);
    const label = action.label as string;
    expect(label.length).toBeLessThanOrEqual(QUICK_REPLY_LABEL_LIMIT);
    expect(label.endsWith("…")).toBe(true);
    const kept = label.slice(0, -1);
    expect(THAI_LABEL.startsWith(kept)).toBe(true);
    // The next character must start a new cluster, not be a stranded mark.
    expect(THAI_LABEL[kept.length]).not.toMatch(THAI_COMBINING);
    // A naive cut at the same budget would strand one.
    expect(THAI_LABEL[QUICK_REPLY_LABEL_LIMIT - 1]).toMatch(THAI_COMBINING);
    // The chat still shows the whole label when the user taps it.
    expect(action.displayText).toBe(THAI_LABEL);
  });

  it("clamps displayText to LINE's 300-character limit", async () => {
    const label = "word ".repeat(80);
    const { message } = await render(card([actions(button("a", label))]));

    const displayText = actionOf(footerOf(message)[0]).displayText as string;
    expect(displayText.length).toBeLessThanOrEqual(DISPLAY_TEXT_LIMIT);
    expect(displayText.endsWith("…")).toBe(true);
  });

  it("falls back to the action ID for a blank label", async () => {
    const { message } = await render(card([actions(button("approve", "  "))]));

    expect(actionOf(footerOf(message)[0]).label).toBe("approve");
  });

  it("keeps exactly four buttons in the footer without quick replies", async () => {
    const buttons = Array.from({ length: FOOTER_BUTTON_LIMIT }, (_, i) =>
      button(`b${i}`, `Button ${i}`)
    );
    const { message, quickReplies, warnings } = await render(
      card([actions(...buttons)])
    );

    expect(footerOf(message)).toHaveLength(FOOTER_BUTTON_LIMIT);
    expect(quickReplies).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("moves buttons past the footer limit into quick replies", async () => {
    const state = createMockState();
    const buttons = Array.from({ length: FOOTER_BUTTON_LIMIT + 2 }, (_, i) =>
      button(`b${i}`, `Button ${i}`, { value: `v${i}` })
    );

    const { message, quickReplies, warnings } = await cardToFlex(
      card([actions(...buttons)]),
      { altText: "x", state }
    );

    expect(footerOf(message).map((node) => actionOf(node).label)).toEqual([
      "Button 0",
      "Button 1",
      "Button 2",
      "Button 3",
    ]);
    expect(quickReplies).toHaveLength(2);
    expect(quickReplies[0]).toMatchObject({
      action: { displayText: "Button 4", label: "Button 4", type: "postback" },
      type: "action",
    });
    expect(
      await decodePostbackData(actionOf(quickReplies[1]).data as string, state)
    ).toEqual({ actionId: "b5", value: "v5" });
    expect(warnings).toEqual([
      'Buttons "Button 4", "Button 5" moved to quick replies: the footer holds 4 buttons.',
    ]);
  });

  it("collects buttons from several action rows and sections in document order", async () => {
    const { message, quickReplies } = await render(
      card([
        actions(button("a", "A"), button("b", "B")),
        { content: "Between", type: "text" },
        {
          children: [
            actions(button("c", "C"), button("d", "D"), button("e", "E")),
          ],
          type: "section",
        },
      ])
    );

    expect(footerOf(message).map((node) => actionOf(node).label)).toEqual([
      "A",
      "B",
      "C",
      "D",
    ]);
    expect(quickReplies.map((item) => item.action.label)).toEqual(["E"]);
  });

  it("caps quick replies at 13 and names the ones dropped", async () => {
    const buttons = Array.from({ length: 30 }, (_, i) =>
      button(`b${i}`, `B${i}`)
    );

    const { quickReplies, warnings } = await render(
      card([actions(...buttons)])
    );

    expect(quickReplies).toHaveLength(QUICK_REPLY_LIMIT);
    expect(quickReplies.at(-1)?.action.label).toBe("B16");
    expect(warnings).toContain(
      'Quick replies are capped at 13; dropped "B17", "B18", "B19", "B20", "B21", "B22", "B23", "B24", "B25", "B26", "B27", "B28", "B29".'
    );
  });

  it("shows a disabled button as an inert label in the footer", async () => {
    const { message, warnings } = await render(
      card([actions(button("a", "Approved", { disabled: true }))])
    );

    const [inert] = footerOf(message);
    expect(inert).toMatchObject({ layout: "vertical", type: "box" });
    expect(inert).not.toHaveProperty("action");
    expect((inert?.contents as Node[] | undefined)?.[0]).toMatchObject({
      color: COLOR_MUTED,
      text: "Approved",
    });
    expect(JSON.stringify(inert)).not.toContain("postback");
    expect(warnings).toEqual([
      'Button "Approved" is disabled; Flex buttons cannot be, so it is shown as an inert label.',
    ]);
  });

  it("omits a disabled button that overflows the footer, since a quick reply cannot be disabled", async () => {
    const buttons = [
      ...Array.from({ length: FOOTER_BUTTON_LIMIT }, (_, i) =>
        button(`b${i}`, `B${i}`)
      ),
      button("off", "Off", { disabled: true }),
    ];

    const { quickReplies, warnings } = await render(
      card([actions(...buttons)])
    );

    expect(quickReplies).toEqual([]);
    expect(warnings).toContain(
      'Disabled button "Off" omitted: it does not fit the footer, and a quick reply cannot be disabled.'
    );
  });

  it("sends a modal button as a regular postback, with a warning", async () => {
    const { message, warnings } = await render(
      card([actions(button("edit", "Edit", { actionType: "modal" }))])
    );

    expect(actionOf(footerOf(message)[0]).type).toBe("postback");
    expect(warnings).toEqual([
      'Button "Edit" opens a modal, which LINE cannot show; it sends a regular postback.',
    ]);
  });

  it("parks a 2,000-character Thai value in state and decodes it back", async () => {
    const state = createMockState();
    const { message, warnings } = await cardToFlex(
      card([actions(button("confirm", "ยืนยัน", { value: THAI_2000 }))]),
      { altText: "x", state }
    );

    const data = actionOf(footerOf(message)[0]).data as string;
    expect(data).toMatch(PARKED_REF);
    expect(data.length).toBeLessThanOrEqual(POSTBACK_DATA_LIMIT);
    expect(state.set).toHaveBeenCalledWith(
      expect.stringMatching(PARKED_KEY),
      { a: "confirm", v: THAI_2000 },
      PARKED_PAYLOAD_TTL_MS
    );
    expect(await decodePostbackData(data, state)).toEqual({
      actionId: "confirm",
      value: THAI_2000,
    });
    expect(warnings).toEqual([]);
  });

  it("drops an oversized value without a state adapter, with a warning", async () => {
    const { message, warnings } = await cardToFlex(
      card([actions(button("confirm", "Confirm", { value: THAI_2000 }))]),
      { altText: "x", state: null }
    );

    const data = actionOf(footerOf(message)[0]).data as string;
    expect(data.length).toBeLessThanOrEqual(POSTBACK_DATA_LIMIT);
    expect(await decodePostbackData(data, null)).toEqual({
      actionId: "confirm",
      value: undefined,
    });
    expect(warnings).toEqual([
      `Value of "Confirm" dropped: its postback exceeds LINE's 300-character limit and no state adapter is available to park it.`,
    ]);
  });

  it("rejects an action ID too long for a postback when there is no state", async () => {
    await expect(
      cardToFlex(
        card([actions(button("a".repeat(POSTBACK_DATA_LIMIT), "Go"))]),
        {
          altText: "x",
          state: null,
        }
      )
    ).rejects.toThrow(ValidationError);
  });

  it("rejects an empty action ID", async () => {
    await expect(render(card([actions(button("", "Go"))]))).rejects.toThrow(
      ValidationError
    );
  });
});

// ---------------------------------------------------------------------------
// Date inputs
// ---------------------------------------------------------------------------

describe("cardToFlex date inputs", () => {
  const dateInput = (extra: Node = {}) => ({
    id: "due",
    label: "Due date",
    type: "date_input",
    ...extra,
  });

  it("renders a date input as LINE's native date picker", async () => {
    const state = createMockState();
    const { message, warnings } = await cardToFlex(
      card([actions(dateInput({ initialValue: "2026-10-09" }))]),
      { altText: "x", state }
    );

    const action = actionOf(footerOf(message)[0]);
    expect(action).toMatchObject({
      initial: "2026-10-09",
      label: "Due date",
      mode: "date",
      type: "datetimepicker",
    });
    expect(
      await decodePostbackData(action.data as string, state, {
        date: "2026-12-01",
      })
    ).toEqual({
      actionId: "due",
      params: { date: "2026-12-01" },
      value: "2026-12-01",
    });
    expect(warnings).toEqual([]);
  });

  it.each([
    ["not a date", "next friday"],
    ["an impossible date", "2026-02-30"],
    ["before 1900", "1899-12-31"],
    ["after 2100", "2101-01-01"],
  ])(
    "starts empty when the initial value is %s, with a warning",
    async (_, initialValue) => {
      const { message, warnings } = await render(
        card([actions(dateInput({ initialValue }))])
      );

      expect(actionOf(footerOf(message)[0])).not.toHaveProperty("initial");
      expect(warnings).toEqual([
        `Date input "Due date" starts empty: LINE needs an initial date between 1900-01-01 and 2100-12-31 as YYYY-MM-DD, got "${initialValue}".`,
      ]);
    }
  );

  it("accepts the picker's boundary dates", async () => {
    for (const initialValue of ["1900-01-01", "2100-12-31", "2024-02-29"]) {
      const { message } = await render(
        card([actions(dateInput({ initialValue }))])
      );
      expect(actionOf(footerOf(message)[0]).initial).toBe(initialValue);
    }
  });

  it("offers an overflowing date input as a quick reply picker", async () => {
    const buttons = Array.from({ length: FOOTER_BUTTON_LIMIT }, (_, i) =>
      button(`b${i}`, `B${i}`)
    );
    const { quickReplies } = await render(
      card([actions(...buttons, dateInput({ label: "เลือกวันที่ส่งสินค้าที่ต้องการ" }))])
    );

    expect(quickReplies[0]?.action).toMatchObject({
      mode: "date",
      type: "datetimepicker",
    });
    expect((quickReplies[0]?.action.label ?? "").length).toBeLessThanOrEqual(
      QUICK_REPLY_LABEL_LIMIT
    );
  });
});

// ---------------------------------------------------------------------------
// Selects and other inputs
// ---------------------------------------------------------------------------

describe("cardToFlex selects", () => {
  const planSelect = (extra: Node = {}) => ({
    id: "plan",
    label: "Plan",
    options: [
      { label: "Basic", value: "basic" },
      { label: "Pro", value: "pro" },
    ],
    type: "select",
    ...extra,
  });

  it("maps each select option to a quick reply that dispatches the select's ID", async () => {
    const state = createMockState();
    const { message, quickReplies, warnings } = await cardToFlex(
      card([actions(planSelect())]),
      { altText: "x", state }
    );

    expect(footerOf(message)).toHaveLength(0);
    expect(quickReplies.map((item) => item.action)).toEqual([
      expect.objectContaining({
        displayText: "Basic",
        label: "Basic",
        type: "postback",
      }),
      expect.objectContaining({
        displayText: "Pro",
        label: "Pro",
        type: "postback",
      }),
    ]);
    expect(
      await decodePostbackData(actionOf(quickReplies[1]).data as string, state)
    ).toEqual({ actionId: "plan", value: "pro" });
    expect(warnings).toEqual([
      'Select "Plan" offered as quick replies: Flex has no select menu.',
    ]);
  });

  it("keeps the select's prompt and current choice visible in the body", async () => {
    const { message } = await render(
      card([actions(planSelect({ initialOption: "pro" }))])
    );

    const [prompt] = bodyOf(message);
    expect(prompt?.contents).toEqual([
      { text: "Plan", type: "span", weight: "bold" },
      { color: COLOR_MUTED, text: "  Pro", type: "span" },
    ]);
  });

  it("shows the placeholder when nothing is chosen yet", async () => {
    const { message } = await render(
      card([actions(planSelect({ placeholder: "Choose a plan" }))])
    );

    expect(textsIn(bodyOf(message))).toEqual(["Plan", "  Choose a plan"]);
  });

  it("treats a radio select the same way", async () => {
    const state = createMockState();
    const { message, quickReplies } = await cardToFlex(
      card([
        actions({
          id: "size",
          label: "Size",
          options: [
            { label: "Small", value: "s" },
            { label: "Large", value: "l" },
          ],
          type: "radio_select",
        }),
      ]),
      { altText: "x", state }
    );

    expect(quickReplies.map((item) => item.action.label)).toEqual([
      "Small",
      "Large",
    ]);
    expect(
      await decodePostbackData(actionOf(quickReplies[0]).data as string, state)
    ).toEqual({ actionId: "size", value: "s" });
    expect(bodyOf(message)[0]).toMatchObject({ text: "Size", weight: "bold" });
  });

  it("clamps long option labels to 20 but shows the whole label when tapped", async () => {
    const label = "เลือกแพ็กเกจรายเดือนแบบพรีเมียม";
    const { quickReplies } = await render(
      card([actions(planSelect({ options: [{ label, value: "premium" }] }))])
    );

    const action = actionOf(quickReplies[0]);
    expect((action.label as string).length).toBeLessThanOrEqual(
      QUICK_REPLY_LABEL_LIMIT
    );
    expect(action.displayText).toBe(label);
  });

  it("queues overflow buttons and select options in document order", async () => {
    const buttons = Array.from({ length: FOOTER_BUTTON_LIMIT + 1 }, (_, i) =>
      button(`b${i}`, `B${i}`)
    );
    const { quickReplies } = await render(
      card([actions(...buttons, planSelect())])
    );

    expect(quickReplies.map((item) => item.action.label)).toEqual([
      "B4",
      "Basic",
      "Pro",
    ]);
  });

  it("warns about a select with no options and offers nothing", async () => {
    const { quickReplies, warnings } = await render(
      card([actions(planSelect({ options: [] }))])
    );

    expect(quickReplies).toEqual([]);
    expect(warnings).toEqual(['Select "Plan" has no options to offer.']);
  });

  it.each([
    [
      "text input",
      {
        id: "name",
        label: "Name",
        placeholder: "Your name",
        type: "text_input",
      },
      'Input "Name" shown as a prompt: LINE has no input fields, so the answer arrives as an ordinary message.',
    ],
    [
      "number input",
      { id: "qty", label: "Quantity", type: "number_input" },
      'Input "Quantity" shown as a prompt: LINE has no input fields, so the answer arrives as an ordinary message.',
    ],
    [
      "external select",
      { id: "customer", label: "Customer", type: "external_select" },
      'External select "Customer" shown as a prompt: LINE cannot load options on demand.',
    ],
  ])(
    "shows a %s as a prompt line, with a warning",
    async (_, input, warning) => {
      const { message, quickReplies, warnings } = await render(
        card([actions(input)])
      );

      expect(textsIn(bodyOf(message))[0]).toBe(input.label);
      expect(quickReplies).toEqual([]);
      expect(footerOf(message)).toHaveLength(0);
      expect(warnings).toEqual([warning]);
    }
  );

  it("shows an unknown action's label as text, or omits it, with a warning", async () => {
    const labelled = await render(
      card([actions({ label: "Notify me", type: "toggle" })])
    );
    const bare = await render(card([actions({ type: "toggle" })]));

    expect(textsIn(bodyOf(labelled.message))).toEqual(["Notify me"]);
    expect(labelled.warnings).toEqual([
      'Unsupported action "toggle" shown as text.',
    ]);
    expect(bare.warnings).toEqual(['Unsupported action "toggle" omitted.']);
  });
});

// ---------------------------------------------------------------------------
// The 30 KB bubble limit
// ---------------------------------------------------------------------------

describe("cardToFlex size limit", () => {
  /** 16 body images with ~2 KB URLs: about 33 KB of JSON. */
  const bigImages = () =>
    Array.from({ length: 16 }, (_, i) => ({
      type: "image",
      url: imageUrl(1990, i),
    }));

  /** A 3 × 200 table: about 60 KB as a grid, a few KB as text. */
  const bigTable = () => ({
    headers: ["Region", "Revenue", "Growth"],
    rows: Array.from({ length: 200 }, (_, i) => [
      `Region ${i}`,
      `${i * 100}`,
      `${i}%`,
    ]),
    type: "table",
  });

  it("drops images first, and says only that", async () => {
    const { message, oversized, warnings } = await render(
      card([{ content: "Gallery", type: "text" }, ...bigImages()], {
        imageUrl: "https://example.com/hero.png",
      })
    );

    expect(oversized).toBe(false);
    expect(flexByteSize(message.contents)).toBeLessThanOrEqual(
      FLEX_BUBBLE_BYTES_LIMIT
    );
    expect(bubbleOf(message).hero).toBeUndefined();
    expect(bodyOf(message).some((node) => node.type === "image")).toBe(false);
    expect(textsIn(bodyOf(message))).toEqual(["Gallery"]);
    expect(warnings).toEqual([
      "Card exceeded LINE's 30720-byte bubble limit, so images were dropped.",
    ]);
  });

  it("collapses a table to text, without claiming to drop images", async () => {
    const { message, oversized, warnings } = await render(card([bigTable()]));

    expect(oversized).toBe(false);
    expect(flexByteSize(message.contents)).toBeLessThanOrEqual(
      FLEX_BUBBLE_BYTES_LIMIT
    );
    const [header, rows] = bodyOf(message);
    expect(header).toMatchObject({
      text: "Region | Revenue | Growth",
      weight: "bold",
    });
    expect(String(rows?.text).split("\n")).toHaveLength(200);
    expect(String(rows?.text).split("\n")[1]).toBe("Region 1 | 100 | 1%");
    expect(warnings).toEqual([
      "Card exceeded LINE's 30720-byte bubble limit, so tables and fields were collapsed to text.",
    ]);
  });

  it("collapses fields to label: value lines", async () => {
    const fields = Array.from({ length: 300 }, (_, i) => ({
      label: `Field ${i}`,
      type: "field",
      value: `Value ${i}`,
    }));
    const { message, oversized } = await render(
      card([{ children: fields, type: "fields" }])
    );

    expect(oversized).toBe(false);
    const [text] = bodyOf(message);
    expect(String(text?.text).split("\n")[2]).toBe("Field 2: Value 2");
  });

  it("drops images and collapses tables when both are needed", async () => {
    const { message, oversized, warnings } = await render(
      card([...bigImages(), bigTable()])
    );

    expect(oversized).toBe(false);
    expect(flexByteSize(message.contents)).toBeLessThanOrEqual(
      FLEX_BUBBLE_BYTES_LIMIT
    );
    expect(warnings).toEqual([
      "Card exceeded LINE's 30720-byte bubble limit, so images were dropped and tables and fields were collapsed to text.",
    ]);
  });

  it("keeps element warnings from the first pass only once", async () => {
    const { warnings } = await render(
      card([
        ...bigImages(),
        bigTable(),
        {
          chart: { segments: [{ label: "A", value: 1 }], type: "pie" },
          title: "Split",
          type: "chart",
        },
      ])
    );

    expect(
      warnings.filter((warning) => warning.startsWith("Chart"))
    ).toHaveLength(1);
  });

  it("flags a card still too big after degrading, with every action as a quick reply", async () => {
    const { oversized, quickReplies, warnings } = await render(
      card([
        { content: "x".repeat(40_000), type: "text" },
        actions(
          ...Array.from({ length: FOOTER_BUTTON_LIMIT + 1 }, (_, i) =>
            button(`b${i}`, `B${i}`)
          ),
          {
            id: "plan",
            label: "Plan",
            options: [{ label: "Pro", value: "pro" }],
            type: "select",
          }
        ),
      ])
    );

    expect(oversized).toBe(true);
    // Footer buttons first, so a text fallback loses none of them.
    expect(quickReplies.map((item) => item.action.label)).toEqual([
      "B0",
      "B1",
      "B2",
      "B3",
      "B4",
      "Pro",
    ]);
    expect(warnings).toContainEqual(expect.stringMatching(STILL_OVERSIZED));
    expect(
      warnings.some((warning) => warning.includes("moved to quick replies"))
    ).toBe(false);
  });

  it("measures the bubble in UTF-8 bytes, where a Thai character costs three", async () => {
    // 10,500 characters, but 31,500 bytes.
    const { oversized } = await render(
      card([{ content: "ก".repeat(10_500), type: "text" }])
    );

    expect(oversized).toBe(true);
  });

  it("explains a disabled footer button left out of the text fallback", async () => {
    const { warnings } = await render(
      card([
        { content: "x".repeat(40_000), type: "text" },
        actions(button("off", "Off", { disabled: true })),
      ])
    );

    expect(warnings).toContain(
      'Disabled button "Off" omitted from the quick replies: a quick reply cannot be disabled.'
    );
  });
});

// ---------------------------------------------------------------------------
// Warnings
// ---------------------------------------------------------------------------

describe("cardToFlex warnings", () => {
  it("reports one reason per element LINE could not show as written", async () => {
    const { warnings } = await render(
      card(
        [
          { type: "image", url: "http://example.com/a.png" },
          { label: "Bad", type: "link", url: "ftp://example.com/file" },
          {
            chart: { segments: [{ label: "A", value: 1 }], type: "pie" },
            title: "Pie",
            type: "chart",
          },
          actions(
            button("off", "Off", { disabled: true }),
            button("edit", "Edit", { actionType: "modal" }),
            { label: "Run", type: "link-button", url: "javascript:void(0)" },
            { id: "name", label: "Name", type: "text_input" },
            {
              id: "plan",
              label: "Plan",
              options: [{ label: "Pro", value: "pro" }],
              type: "select",
            }
          ),
        ],
        { imageUrl: "http://example.com/hero.png" }
      )
    );

    // Actions are encoded first; the rest follows the card top to bottom.
    expect(warnings).toEqual([
      expect.stringMatching(BUTTON_OFF_DISABLED),
      expect.stringMatching(BUTTON_EDIT_MODAL),
      expect.stringMatching(LINK_BUTTON_RUN_AS_TEXT),
      expect.stringMatching(INPUT_NAME_PROMPT),
      expect.stringMatching(SELECT_PLAN_QUICK_REPLIES),
      expect.stringMatching(HERO_HTTP_OMITTED),
      expect.stringMatching(IMAGE_HTTP_AS_LINK),
      expect.stringMatching(LINK_BAD_AS_TEXT),
      'Chart "Pie" rendered as text: Flex has no chart component.',
    ]);
  });

  it("does not repeat an identical warning", async () => {
    const { warnings } = await render(
      card([
        { type: "image", url: "http://example.com/a.png" },
        { type: "image", url: "http://example.com/a.png" },
      ])
    );

    expect(warnings).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Runtime shapes the SDK types do not promise
// ---------------------------------------------------------------------------

describe("cardToFlex runtime shapes", () => {
  it("renders bare JSX text as text", async () => {
    const element = toCardElement(
      jsxs(Card, {
        children: [
          "Hello from JSX",
          jsx(Section, { children: "Inside a section" }),
          jsx(CardText, { children: "Typed text" }),
        ],
        title: "JSX",
      })
    );
    expect(element?.children[0]).toBe("Hello from JSX");

    const { message, warnings } = await render(element as CardElement);

    expect(textsIn(bodyOf(message))).toEqual([
      "JSX",
      "Hello from JSX",
      "Inside a section",
      "Typed text",
    ]);
    expect(warnings).toEqual([]);
  });

  it("renders bare text inside an action row above its buttons", async () => {
    const { message } = await render(
      card([actions("Pick one:", button("ok", "OK"))])
    );

    expect(textsIn(bodyOf(message))).toEqual(["Pick one:"]);
    expect(footerOf(message)).toHaveLength(1);
  });

  it("skips conditional children left as null, undefined, or false", async () => {
    const { message, warnings } = await render(
      card([
        null,
        false,
        undefined,
        { content: "Shown", type: "text" },
        {
          children: [false, { content: "Nested", type: "text" }, null],
          type: "section",
        },
        {
          children: [
            null,
            { label: "Plan", type: "field", value: "Pro" },
            false,
          ],
          type: "fields",
        },
        actions(null, button("ok", "OK"), false),
      ])
    );

    expect(textsIn(bodyOf(message))).toEqual([
      "Shown",
      "Nested",
      "Plan",
      "Pro",
    ]);
    expect(footerOf(message)).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it("renders numbers in table cells and fields instead of crashing", async () => {
    const { message } = await render(
      card([
        {
          headers: ["Item", "Qty"],
          rows: [
            ["Tea", 2],
            ["Cake", 0],
          ],
          type: "table",
        },
        {
          children: [{ label: "Total", type: "field", value: 120 }],
          type: "fields",
        },
      ])
    );

    expect(textsIn(bodyOf(message))).toEqual([
      "Item",
      "Qty",
      "Tea",
      "2",
      "Cake",
      "0",
      "Total",
      "120",
    ]);
  });

  it("collects no actions from conditional leftovers", () => {
    const { actions: found } = collectActions([
      null,
      actions(false, button("ok", "OK")),
    ] as unknown as CardChild[]);

    expect(found.map((action) => action.kind)).toEqual(["button"]);
  });
});

// ---------------------------------------------------------------------------
// collectActions and truncate
// ---------------------------------------------------------------------------

describe("collectActions", () => {
  it("finds buttons nested inside sections", () => {
    const { buttons } = collectActions([
      {
        children: [actions(button("deep", "Deep"))],
        type: "section",
      },
    ]);

    expect(buttons.map((element) => element.label)).toEqual(["Deep"]);
  });

  it("classifies every action child and flattens select options", () => {
    const {
      actions: found,
      buttons,
      selects,
    } = collectActions([
      actions(
        button("a", "A"),
        { label: "L", type: "link-button", url: "https://example.com" },
        {
          id: "plan",
          label: "Plan",
          options: [
            { label: "Basic", value: "basic" },
            { label: "Pro", value: "pro" },
          ],
          type: "select",
        },
        {
          id: "size",
          label: "Size",
          options: [{ label: "S", value: "s" }],
          type: "radio_select",
        },
        { id: "due", label: "Due", type: "date_input" },
        { id: "name", label: "Name", type: "text_input" }
      ),
    ]);

    expect(found.map((action) => action.kind)).toEqual([
      "button",
      "link-button",
      "select",
      "select",
      "date-picker",
      "unsupported",
    ]);
    expect(buttons.map((element) => element.type)).toEqual([
      "button",
      "link-button",
    ]);
    expect(selects).toEqual([
      { id: "plan", label: "Basic", value: "basic" },
      { id: "plan", label: "Pro", value: "pro" },
      { id: "size", label: "S", value: "s" },
    ]);
  });
});

describe("truncate", () => {
  it("leaves short text alone and ellipsises long text", () => {
    expect(truncate("short", 20)).toBe("short");
    expect(truncate("x".repeat(30), 10)).toHaveLength(10);
    expect(truncate("x".repeat(30), 10).endsWith("…")).toBe(true);
  });
});

describe("tel: links", () => {
  it("drops the spaces people write in phone numbers", async () => {
    const result = await cardToFlex(
      {
        children: [
          {
            children: [
              {
                label: "Call us",
                type: "link-button",
                url: "tel:+66 2 123 4567",
              },
            ],
            type: "actions",
          },
        ],
        title: "Contact",
        type: "card",
      } as never,
      { altText: "Contact", state: null }
    );

    expect(JSON.stringify(result.message.contents)).toContain(
      '"uri":"tel:+6621234567"'
    );
  });
});
