import { parseMarkdown, type Root } from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  COLOR_CODE_BACKGROUND,
  COLOR_LINK,
  COLOR_MUTED,
  FLEX_ACTION_LABEL_LIMIT,
  FLEX_ALT_TEXT_LIMIT,
  FLEX_BUBBLE_BYTES_LIMIT,
  fitsFlexLimits,
  flexByteSize,
} from "../format/flex";
import { convertLineEmoji, markdownToLineText } from "../format/markdown";
import {
  COLOR_INLINE_CODE,
  COLOR_QUOTE_BAR,
  LINK_BUTTON_LIMIT,
  type MarkdownToFlexOptions,
  markdownToFlex,
  markdownToFlexComponents,
  shouldRenderFlex,
} from "../format/rich";
import type {
  LineFlexBubble,
  LineFlexComponent,
  LineFlexMessage,
  LineUriAction,
} from "../types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Schemes LINE's URI action opens (Messaging API reference, URI action). */
const URI_SCHEMES = new Set(["http:", "https:", "line:", "tel:"]);

/** Most characters a URI action `uri` may hold. */
const URI_LIMIT = 1000;

/** Most characters a Flex image `url` may hold. */
const IMAGE_URL_LIMIT = 2000;

/** Thai vowel and tone marks that combine with the consonant before them. */
const THAI_COMBINING_MARK = /^[ัิ-ฺ็-๎]/;

/** Whitespace, which no valid URI contains. */
const WHITESPACE = /\s/;

/** A Thai host in punycode, then a Thai path percent-encoded as UTF-8. */
const PUNYCODE_HOST_THAI_PATH = /^https:\/\/xn--[^/]+\/%E0%B8%AB/;

/** The ellipsis `truncate` ends shortened text with. */
const TRAILING_ELLIPSIS = /…$/;

/** One or more `word`s and nothing else. */
const WORDS_ONLY = /^(?:word )*word$/;

const graphemes = new Intl.Segmenter("th", { granularity: "grapheme" });

/** UTF-16 offsets where a grapheme cluster ends. */
function graphemeBoundaries(text: string): Set<number> {
  const boundaries = new Set<number>([0]);
  for (const { index, segment } of graphemes.segment(text)) {
    boundaries.add(index + segment.length);
  }
  return boundaries;
}

/** The first item; throws when there is none. */
function first<T>(items: readonly T[]): T {
  return at(items, 0);
}

/** The item at `index`; throws when there is none. */
function at<T>(items: readonly T[], index: number): T {
  if (index >= items.length) {
    throw new Error(`Expected an item at ${index}, got ${items.length} items`);
  }
  return items[index] as T;
}

function childrenOf(component: LineFlexComponent): LineFlexComponent[] {
  const { contents } = component;
  return Array.isArray(contents) ? (contents as LineFlexComponent[]) : [];
}

/** Every component of a tree, depth first, spans included. */
function* walk(component: LineFlexComponent): Generator<LineFlexComponent> {
  yield component;
  for (const child of childrenOf(component)) {
    yield* walk(child);
  }
}

/** The bubble a message holds; throws for a carousel. */
function bubbleOf(message: LineFlexMessage): LineFlexBubble {
  const { contents } = message;
  if (contents.type !== "bubble") {
    throw new Error(`Expected a bubble, got a ${contents.type}`);
  }
  return contents as LineFlexBubble;
}

/** Top-level blocks in a message's body. */
function blocksOf(message: LineFlexMessage): LineFlexComponent[] {
  return bubbleOf(message).body?.contents ?? [];
}

/** Every component in every message. */
function componentsOf(
  messages: readonly LineFlexMessage[]
): LineFlexComponent[] {
  const all: LineFlexComponent[] = [];
  for (const message of messages) {
    for (const block of blocksOf(message)) {
      all.push(...walk(block));
    }
  }
  return all;
}

function ofType(
  component: LineFlexComponent | readonly LineFlexMessage[],
  type: LineFlexComponent["type"]
): LineFlexComponent[] {
  const all = Array.isArray(component)
    ? componentsOf(component)
    : [...walk(component as LineFlexComponent)];
  return all.filter((node) => node.type === type);
}

/** The URI action a component carries; throws when it has none. */
function actionOf(component: LineFlexComponent): LineUriAction {
  if (component.action === undefined) {
    throw new Error(`Expected an action on ${JSON.stringify(component)}`);
  }
  return component.action as LineUriAction;
}

/** Every URI action in a tree, from buttons, tappable text, and images. */
function actionsIn(
  component: LineFlexComponent | readonly LineFlexMessage[]
): LineUriAction[] {
  const all = Array.isArray(component)
    ? componentsOf(component)
    : [...walk(component as LineFlexComponent)];
  return all
    .filter((node) => node.action !== undefined)
    .map((node) => node.action as LineUriAction);
}

/** Visible text of a tree: plain text components and spans, in order. */
function textOf(component: LineFlexComponent): string {
  let text = "";
  for (const node of walk(component)) {
    if (node.type === "span") {
      text += node.text as string;
    } else if (node.type === "text" && node.contents === undefined) {
      text += node.text as string;
    }
  }
  return text;
}

/** The spans of a text component; throws for any other component. */
function spansOf(component: LineFlexComponent): LineFlexComponent[] {
  if (component.type !== "text") {
    throw new Error(`Expected a text component, got a ${component.type}`);
  }
  return childrenOf(component);
}

/** The span showing `text`; throws when there is none. */
function spanWith(
  component: LineFlexComponent,
  text: string
): LineFlexComponent {
  const span = spansOf(component).find((candidate) => candidate.text === text);
  if (!span) {
    throw new Error(`No span "${text}" in ${JSON.stringify(component)}`);
  }
  return span;
}

// The assertion helpers below run inside tests; biome cannot see that.
// biome-ignore-start lint/suspicious/noMisplacedAssertion: assertion helpers called from tests

function expectValidUriAction(action: LineUriAction): void {
  expect(action.type).toBe("uri");
  expect(action.uri.length).toBeGreaterThan(0);
  expect(action.uri.length).toBeLessThanOrEqual(URI_LIMIT);
  expect(action.uri).not.toMatch(WHITESPACE);
  expect(URI_SCHEMES.has(new URL(action.uri).protocol)).toBe(true);
  if (action.label !== undefined) {
    expect(action.label.length).toBeGreaterThan(0);
    expect(action.label.length).toBeLessThanOrEqual(FLEX_ACTION_LABEL_LIMIT);
  }
}

/** One component against what the Messaging API validates. */
function expectValidComponent(component: LineFlexComponent): void {
  switch (component.type) {
    case "text": {
      expect(typeof component.text).toBe("string");
      expect((component.text as string).length).toBeGreaterThan(0);
      if (component.contents !== undefined) {
        expect(childrenOf(component).length).toBeGreaterThan(0);
      }
      break;
    }
    case "span": {
      expect(typeof component.text).toBe("string");
      expect((component.text as string).length).toBeGreaterThan(0);
      break;
    }
    case "button": {
      const action = actionOf(component);
      // Flex buttons require a label.
      expect(typeof action.label).toBe("string");
      break;
    }
    case "image": {
      const url = component.url as string;
      expect(new URL(url).protocol).toBe("https:");
      expect(url.length).toBeLessThanOrEqual(IMAGE_URL_LIMIT);
      break;
    }
    case "box": {
      expect(Array.isArray(component.contents)).toBe(true);
      break;
    }
    case "separator":
      break;
    default:
      // Filler is deprecated; nothing else is ever emitted.
      throw new Error(`unexpected ${component.type} component`);
  }
  if (component.action !== undefined) {
    expectValidUriAction(component.action as LineUriAction);
  }
}

/** Assert every message is something LINE accepts. */
function expectValidMessages(messages: readonly LineFlexMessage[]): void {
  for (const message of messages) {
    expect(message.type).toBe("flex");
    expect(message.altText.trim()).not.toBe("");
    expect(message.altText.length).toBeLessThanOrEqual(FLEX_ALT_TEXT_LIMIT);

    const bubble = bubbleOf(message);
    expect(fitsFlexLimits(bubble)).toBe(true);
    expect(flexByteSize(bubble)).toBeLessThanOrEqual(FLEX_BUBBLE_BYTES_LIMIT);
    expect(bubble.size).toBe("giga");
    expect(bubble.body?.layout).toBe("vertical");
    expect(blocksOf(message).length).toBeGreaterThan(0);
    for (const block of blocksOf(message)) {
      for (const component of walk(block)) {
        expectValidComponent(component);
      }
    }
  }
}

// biome-ignore-end lint/suspicious/noMisplacedAssertion: assertion helpers called from tests

/** Render Markdown and check every invariant LINE enforces. */
function render(
  input: string | Root,
  options?: MarkdownToFlexOptions
): LineFlexMessage[] {
  const messages = markdownToFlex(input, options);
  expectValidMessages(messages);
  return messages;
}

/** Blocks of Markdown that fits one bubble; throws when it needs more. */
function renderBlocks(markdown: string): LineFlexComponent[] {
  const messages = render(markdown);
  if (messages.length !== 1) {
    throw new Error(`Expected one message, got ${messages.length}`);
  }
  return blocksOf(first(messages));
}

/** The one block Markdown renders to; throws when it renders more. */
function renderBlock(markdown: string): LineFlexComponent {
  const blocks = renderBlocks(markdown);
  if (blocks.length !== 1) {
    throw new Error(`Expected one block, got ${blocks.length}`);
  }
  return first(blocks);
}

/** Markdown of at least `length` characters: numbered lines of code. */
function codeLines(length: number): string {
  const lines: string[] = [];
  let total = 0;
  for (let index = 0; total < length; index += 1) {
    const line = `const value${index} = compute(${index}, "x"); // line ${index}`;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join("\n");
}

/** Code panels across messages, as [language label, code] pairs. */
function codePanels(messages: readonly LineFlexMessage[]): LineFlexComponent[] {
  return ofType(messages, "box").filter(
    (box) => box.backgroundColor === COLOR_CODE_BACKGROUND
  );
}

/** The code text of a code panel: its last text component. */
function codeOf(panel: LineFlexComponent): string {
  const texts = ofType(panel, "text");
  return texts.at(-1)?.text as string;
}

/** List rows across messages: horizontal boxes whose first column is a marker. */
function markerOf(row: LineFlexComponent): string {
  const [markerColumn] = childrenOf(row);
  const [marker] = markerColumn ? childrenOf(markerColumn) : [];
  return (marker?.text as string | undefined) ?? "";
}

/** Rows of a rendered list block, top level only; throws for anything else. */
function rowsOf(list: LineFlexComponent): LineFlexComponent[] {
  if (list.type !== "box" || list.layout !== "vertical") {
    throw new Error(`Expected a vertical box, got ${JSON.stringify(list)}`);
  }
  return childrenOf(list);
}

beforeEach(() => {
  // Rendering is pure; fail loudly if anything ever reaches for the network.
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
// shouldRenderFlex
// ---------------------------------------------------------------------------

describe("shouldRenderFlex", () => {
  const ast = (markdown: string): Root => parseMarkdown(markdown);

  it("always renders Flex in flex mode, even for casual text", () => {
    expect(shouldRenderFlex(ast("hi there"), "flex")).toBe(true);
    expect(shouldRenderFlex(ast(""), "flex")).toBe(true);
  });

  it("never renders Flex in text mode, even for a table", () => {
    expect(shouldRenderFlex(ast("| a |\n|---|\n| 1 |"), "text")).toBe(false);
    expect(shouldRenderFlex(ast("```\ncode\n```"), "text")).toBe(false);
  });

  describe("auto", () => {
    it.each([
      ["a greeting", "Hello! How can I help you today?"],
      ["Thai chat", "สวัสดีครับ มีอะไรให้ช่วยไหมครับ"],
      ["inline styles", "This is **bold**, _italic_, ~~gone~~, and `code`."],
      ["a link", "See [the docs](https://example.com/docs)."],
      ["one heading", "# Summary\n\nAll good."],
      ["a list", "- one\n- two\n  - nested"],
      ["a quote", "> quoted\n> text"],
      ["an image", "![cat](https://example.com/cat.png)"],
      ["an empty code block", "```\n   \n```"],
      ["nothing", ""],
    ])("keeps %s as plain text", (_name, markdown) => {
      expect(shouldRenderFlex(ast(markdown), "auto")).toBe(false);
    });

    it.each([
      ["a table", "| Name | Qty |\n|---|---|\n| Apple | 3 |"],
      ["a fenced code block", "Run:\n\n```\nnpm test\n```"],
      ["a code block with a language", "```ts\nconst a = 1;\n```"],
      ["two headings", "# One\n\ntext\n\n## Two\n\nmore"],
      ["a table inside a quote", "> | a |\n> |---|\n> | 1 |"],
      ["code inside a list item", "- step\n\n  ```sh\n  npm i\n  ```"],
      ["headings inside quotes", "> # One\n\n> ## Two"],
      ["Thai headings", "# หัวข้อ\n\nเนื้อหา\n\n## หัวข้อย่อย"],
    ])("upgrades %s to Flex", (_name, markdown) => {
      expect(shouldRenderFlex(ast(markdown), "auto")).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// markdownToFlex
// ---------------------------------------------------------------------------

describe("markdownToFlex", () => {
  describe("messages", () => {
    it("renders short Markdown as one Flex message holding one giga bubble", () => {
      const messages = render("# Title\n\nBody text.");
      expect(messages).toHaveLength(1);
      const message = first(messages);
      expect(message.type).toBe("flex");
      expect(bubbleOf(message).size).toBe("giga");
      expect(blocksOf(message).map(textOf)).toEqual(["Title", "Body text."]);
    });

    it.each([
      ["empty input", ""],
      ["whitespace", "   \n\n  "],
      ["a lone rule", "---"],
      ["an empty code block", "```ts\n\n```"],
      [
        "an inline image without a description",
        "![](data:image/png;base64,AAAA)",
      ],
      ["a link definition", "[id]: https://example.com"],
    ])("returns no messages for %s", (_name, markdown) => {
      expect(markdownToFlex(markdown)).toEqual([]);
    });

    it("renders a parsed AST the same as its source", () => {
      const markdown =
        "# T\n\n**b** [l](https://example.com)\n\n| a |\n|---|\n| 1 |";
      expect(markdownToFlex(parseMarkdown(markdown))).toEqual(
        markdownToFlex(markdown)
      );
    });

    it("never modifies the AST it is given", () => {
      const ast = parseMarkdown(
        "[ref][id] {{emoji:thumbs_up}}\n\n" +
          `\`\`\`\n${codeLines(40_000)}\n\`\`\`\n\n- ${"long ".repeat(9000)}\n\n[id]: https://example.com`
      );
      const before = structuredClone(ast);
      render(ast);
      expect(ast).toEqual(before);
    });

    it("turns emoji placeholders into Unicode", () => {
      const block = renderBlock("Done {{emoji:thumbs_up}}");
      expect(textOf(block)).toBe(convertLineEmoji("Done {{emoji:thumbs_up}}"));
      expect(textOf(block)).not.toContain("{{");
    });

    it("resolves reference-style links and images", () => {
      const blocks = renderBlocks(
        "[Docs][d]\n\n![Chart][c]\n\n[d]: https://example.com/docs\n[c]: https://example.com/c.png"
      );
      expect(blocks).toHaveLength(2);
      expect(actionOf(at(blocks, 0)).uri).toBe("https://example.com/docs");
      expect(first(ofType(at(blocks, 1), "image")).url).toBe(
        "https://example.com/c.png"
      );
    });
  });

  describe("headings", () => {
    it.each([
      [1, "lg"],
      [2, "md"],
      [3, "sm"],
      [4, "sm"],
      [6, "sm"],
    ])("renders h%i bold at size %s", (depth, size) => {
      const block = renderBlock(`${"#".repeat(depth)} Heading`);
      expect(block).toMatchObject({
        size,
        text: "Heading",
        type: "text",
        weight: "bold",
        wrap: true,
      });
    });

    it("keeps inline styles in a heading, every span bold", () => {
      const block = renderBlock("## Plan for _next_ week");
      expect(textOf(block)).toBe("Plan for next week");
      for (const span of spansOf(block)) {
        expect(span).toMatchObject({ size: "md", weight: "bold" });
      }
      expect(spanWith(block, "next").style).toBe("italic");
    });

    it("drops an empty heading", () => {
      expect(renderBlocks("#\n\ntext").map(textOf)).toEqual(["text"]);
    });
  });

  describe("paragraphs", () => {
    it("renders plain text as one small wrapping text component", () => {
      expect(renderBlock("Just some text.")).toEqual({
        size: "sm",
        text: "Just some text.",
        type: "text",
        wrap: true,
      });
    });

    it("renders strong, emphasis, strikethrough, and inline code as spans", () => {
      const block = renderBlock(
        "Plain **bold** _italic_ ~~struck~~ `code` ***both***"
      );
      // A text with spans keeps a placeholder text; LINE ignores it.
      expect(block.text).toBe(" ");
      expect(block.wrap).toBe(true);
      expect(textOf(block)).toBe("Plain bold italic struck code both");
      expect(spanWith(block, "bold").weight).toBe("bold");
      expect(spanWith(block, "italic").style).toBe("italic");
      expect(spanWith(block, "struck").decoration).toBe("line-through");
      expect(spanWith(block, "code").color).toBe(COLOR_INLINE_CODE);
      expect(spanWith(block, "both")).toMatchObject({
        style: "italic",
        weight: "bold",
      });
      for (const span of spansOf(block)) {
        expect(span.size).toBe("sm");
      }
    });

    it("keeps hard line breaks and soft line breaks as newlines", () => {
      expect(textOf(renderBlock("one  \ntwo\nthree"))).toBe("one\ntwo\nthree");
    });

    it("marks footnote references and renders their definitions small and muted", () => {
      const [paragraph, note] = renderBlocks("Fact[^1].\n\n[^1]: The source.");
      expect(spanWith(paragraph as LineFlexComponent, "[1]").color).toBe(
        COLOR_MUTED
      );
      expect(note?.layout).toBe("horizontal");
      expect(textOf(note as LineFlexComponent)).toBe("[1]The source.");
      for (const text of ofType(note as LineFlexComponent, "text")) {
        expect(text).toMatchObject({ color: COLOR_MUTED, size: "xs" });
      }
    });

    it("keeps raw HTML as written, with <br> as a newline", () => {
      expect(textOf(renderBlock("a<br>b <kbd>x</kbd>"))).toBe(
        "a\nb <kbd>x</kbd>"
      );
      expect(textOf(renderBlock("<div>block</div>"))).toBe("<div>block</div>");
    });

    it("renders Thai text unchanged", () => {
      const block = renderBlock("ภาษาไทย **ตัวหนา** และ _ตัวเอียง_");
      expect(textOf(block)).toBe("ภาษาไทย ตัวหนา และ ตัวเอียง");
      expect(spanWith(block, "ตัวหนา").weight).toBe("bold");
    });
  });

  describe("links", () => {
    it("makes a paragraph that is only a link tappable text", () => {
      const block = renderBlock(
        "[Open the dashboard](https://example.com/dash)"
      );
      expect(block).toMatchObject({
        color: COLOR_LINK,
        decoration: "underline",
        size: "sm",
        text: "Open the dashboard",
        type: "text",
      });
      // A label on a non-button action is never displayed, so none is sent.
      expect(block.action).toEqual({
        type: "uri",
        uri: "https://example.com/dash",
      });
      expect(ofType(render("[x](https://example.com)"), "button")).toEqual([]);
    });

    it("makes bare and autolinked URLs tappable as written", () => {
      expect(renderBlock("https://example.com/a")).toMatchObject({
        action: { type: "uri", uri: "https://example.com/a" },
        text: "https://example.com/a",
      });
      expect(renderBlock("<https://example.com/b>")).toMatchObject({
        action: { uri: "https://example.com/b" },
        text: "https://example.com/b",
      });
      // A bare origin is kept as written, as every builder keeps it.
      expect(renderBlock("www.example.com")).toMatchObject({
        action: { uri: "http://www.example.com" },
        text: "www.example.com",
      });
    });

    it("looks through emphasis around a lone link and keeps its style", () => {
      expect(
        renderBlock("**[Download](https://example.com/r.pdf)**")
      ).toMatchObject({
        action: { uri: "https://example.com/r.pdf" },
        text: "Download",
        weight: "bold",
      });
      expect(renderBlock("_[Read](https://example.com/read)_")).toMatchObject({
        action: { uri: "https://example.com/read" },
        style: "italic",
      });
    });

    it("keeps a lone link in a heading in heading style", () => {
      expect(renderBlock("## [Docs](https://example.com/docs)")).toMatchObject({
        action: { uri: "https://example.com/docs" },
        size: "md",
        weight: "bold",
      });
    });

    it("styles links inside text and adds a button for each", () => {
      const block = renderBlock(
        "See [the guide](https://example.com/guide) for **details**."
      );
      expect(block).toMatchObject({ layout: "vertical", type: "box" });
      const [text, button] = childrenOf(block);
      expect(textOf(text as LineFlexComponent)).toBe(
        "See the guide for details."
      );
      expect(spanWith(text as LineFlexComponent, "the guide")).toMatchObject({
        color: COLOR_LINK,
        decoration: "underline",
      });
      expect(button).toEqual({
        action: {
          label: "the guide",
          type: "uri",
          uri: "https://example.com/guide",
        },
        height: "sm",
        style: "link",
        type: "button",
      });
    });

    it(`adds at most ${LINK_BUTTON_LIMIT} buttons; later links show their URL`, () => {
      const block = renderBlock(
        "Read [one](https://a.example/1), [two](https://a.example/2), " +
          "[three](https://a.example/3), [four](https://a.example/4) and [five](https://a.example/5)."
      );
      const buttons = ofType(block, "button");
      expect(buttons).toHaveLength(LINK_BUTTON_LIMIT);
      expect(buttons.map((button) => actionOf(button).uri)).toEqual([
        "https://a.example/1",
        "https://a.example/2",
        "https://a.example/3",
      ]);

      const text = first(ofType(block, "text"));
      expect(textOf(text)).toBe(
        "Read one, two, three, four (https://a.example/4) and five (https://a.example/5)."
      );
      expect(spanWith(text, "three").color).toBe(COLOR_LINK);
      // Links past the cap read as plain text followed by their muted URL.
      expect(spanWith(text, ", four")).toEqual({
        size: "sm",
        text: ", four",
        type: "span",
      });
      expect(spanWith(text, " (https://a.example/4)").color).toBe(COLOR_MUTED);
      expect(spanWith(text, " and five").decoration).toBeUndefined();
      expect(spanWith(text, " (https://a.example/5)").color).toBe(COLOR_MUTED);
    });

    it("shares one button between links to the same URL", () => {
      const block = renderBlock(
        "[first](https://example.com/x) and [again](https://example.com/x)"
      );
      const buttons = ofType(block, "button");
      expect(buttons).toHaveLength(1);
      expect(actionOf(first(buttons)).label).toBe("first");
      expect(spanWith(first(ofType(block, "text")), "again").color).toBe(
        COLOR_LINK
      );
    });

    it(`truncates button labels to ${FLEX_ACTION_LABEL_LIMIT} characters`, () => {
      const label = "Download the complete quarterly report for 2026";
      const block = renderBlock(`Get [${label}](https://example.com/r) now`);
      const action = actionOf(first(ofType(block, "button")));
      expect(action.label).toBe(
        `${label.slice(0, FLEX_ACTION_LABEL_LIMIT - 1)}…`
      );
      expect(action.label?.length).toBe(FLEX_ACTION_LABEL_LIMIT);
    });

    it("never cuts a Thai label inside a character cluster", () => {
      // 1 + 3n code units: clusters end at 1, 4, 7, …, never at 39.
      const label = `ก${"ที่นี่".repeat(10)}`;
      const block = renderBlock(`อ่าน [${label}](https://example.com/th) ต่อ`);
      const action = actionOf(first(ofType(block, "button")));
      expect(action.label).toBe(`${label.slice(0, 37)}…`);
      expect(
        graphemeBoundaries(label).has((action.label?.length ?? 0) - 1)
      ).toBe(true);
    });

    it("labels a button with a bare URL by its readable form", () => {
      const block = renderBlock("Visit https://example.com/path/ today");
      expect(actionOf(first(ofType(block, "button")))).toEqual({
        label: "example.com/path",
        type: "uri",
        uri: "https://example.com/path/",
      });
    });

    it("shows a bare URL among text once, on its button", () => {
      const block = renderBlock(
        "แก้ไขรายการได้ที่ลิงก์นี้: https://thai-quotation-agent.vercel.app/q/BFdALds1YwSjQoega4axNw"
      );
      const text = first(ofType(block, "text"));
      expect(textOf(text)).toBe("แก้ไขรายการได้ที่ลิงก์นี้: ");
      expect(textOf(text)).not.toContain("https://");
      const buttons = ofType(block, "button");
      expect(buttons).toHaveLength(1);
      expect(actionOf(first(buttons)).uri).toBe(
        "https://thai-quotation-agent.vercel.app/q/BFdALds1YwSjQoega4axNw"
      );
    });

    it("still writes a labelled link in the text and on its button", () => {
      const block = renderBlock(
        "Open [the draft](https://example.com/q/1) to edit it."
      );
      expect(textOf(first(ofType(block, "text")))).toBe(
        "Open the draft to edit it."
      );
      expect(actionOf(first(ofType(block, "button"))).label).toBe("the draft");
    });

    it("percent-encodes Thai URLs and shows them decoded", () => {
      const block = renderBlock("ดู https://example.com/บทความ/ภาษาไทย ครับ");
      const action = actionOf(first(ofType(block, "button")));
      expect(action.uri).toBe(
        `https://example.com/${encodeURIComponent("บทความ")}/${encodeURIComponent("ภาษาไทย")}`
      );
      expect(action.label).toBe("example.com/บทความ/ภาษาไทย");

      const lone = renderBlock("[อ่านต่อ](https://ตัวอย่าง.ไทย/หน้า)");
      expect(lone.text).toBe("อ่านต่อ");
      expect(actionOf(lone).uri).toMatch(PUNYCODE_HOST_THAI_PATH);
    });

    it.each([
      ["tel", "[Call us](tel:+6621234567)", "tel:+6621234567"],
      // RFC 3966 numbers dial the same without the spaces people type.
      ["tel with spaces", "[Call](<tel:+66 81 234 5678>)", "tel:+66812345678"],
      ["line", "[Add friend](line://ti/p/@example)", "line://ti/p/@example"],
      ["http", "[Old site](http://example.com/)", "http://example.com/"],
    ])("opens %s links, which LINE supports", (_scheme, markdown, uri) => {
      expect(actionOf(renderBlock(markdown)).uri).toBe(uri);
      expect(
        actionOf(first(ofType(renderBlock(`Text ${markdown} text`), "button")))
          .uri
      ).toBe(uri);
    });

    it.each([
      [
        "mailto",
        "[Email us](mailto:help@example.com)",
        "Email us (mailto:help@example.com)",
      ],
      [
        "javascript",
        "[Click](javascript:alert(1))",
        "Click (javascript:alert(1))",
      ],
      ["ftp", "[Files](ftp://example.com/f)", "Files (ftp://example.com/f)"],
      ["relative", "[Docs](/docs/start)", "Docs (/docs/start)"],
      ["line with spaces", "[Open](<line:some path>)", "Open (line:some path)"],
    ])("keeps %s links as readable text", (_name, markdown, text) => {
      const messages = render(markdown);
      expect(actionsIn(messages)).toEqual([]);
      expect(textOf(first(blocksOf(first(messages))))).toBe(text);
    });

    it("shows an autolinked email address once", () => {
      const messages = render("Write to help@example.com today");
      expect(actionsIn(messages)).toEqual([]);
      expect(textOf(first(blocksOf(first(messages))))).toBe(
        "Write to help@example.com today"
      );
    });

    it(`keeps links longer than ${URI_LIMIT} characters as text`, () => {
      const url = `https://example.com/${"a".repeat(URI_LIMIT)}`;
      for (const markdown of [`[long](${url})`, `See [long](${url}) here`]) {
        const messages = render(markdown);
        expect(actionsIn(messages)).toEqual([]);
        expect(textOf(first(blocksOf(first(messages))))).toContain(
          `long (${url})`
        );
      }
    });

    it("lets the link around an image decide where a tap goes", () => {
      const block = renderBlock(
        "See [![logo](https://example.com/logo.png)](https://example.com) here"
      );
      expect(actionsIn(block).map((action) => action.uri)).toEqual([
        "https://example.com",
      ]);
      expect(actionOf(first(ofType(block, "button"))).label).toBe("logo");
      expect(textOf(first(ofType(block, "text")))).toBe("See logo here");
    });

    it("adds buttons for links in table cells under the table", () => {
      const block = renderBlock(
        "| Site | Note |\n|---|---|\n| [Docs](https://example.com/docs) | **read** |"
      );
      const buttons = ofType(block, "button");
      expect(buttons.map((button) => actionOf(button))).toEqual([
        { label: "Docs", type: "uri", uri: "https://example.com/docs" },
      ]);
      expect(childrenOf(block).at(-1)).toBe(first(buttons));
    });
  });

  describe("images", () => {
    it("renders an https PNG as a Flex image that opens it, captioned by its alt", () => {
      const block = renderBlock(
        "![Sales chart](https://example.com/chart.png)"
      );
      expect(block).toMatchObject({ layout: "vertical", type: "box" });
      const [image, caption] = childrenOf(block);
      expect(image).toEqual({
        action: { type: "uri", uri: "https://example.com/chart.png" },
        aspectMode: "fit",
        aspectRatio: "4:3",
        size: "full",
        type: "image",
        url: "https://example.com/chart.png",
      });
      expect(caption).toMatchObject({
        align: "center",
        color: COLOR_MUTED,
        size: "xs",
        text: "Sales chart",
      });
    });

    it("renders an image without alt text as the bare image", () => {
      expect(renderBlock("![](https://example.com/a.jpg)")).toMatchObject({
        type: "image",
        url: "https://example.com/a.jpg",
      });
    });

    it("renders several images in one paragraph one under another", () => {
      const block = renderBlock(
        "![a](https://example.com/a.png)\n![b](https://example.com/b.jpeg)"
      );
      expect(ofType(block, "image").map((image) => image.url)).toEqual([
        "https://example.com/a.png",
        "https://example.com/b.jpeg",
      ]);
    });

    it("turns an http image into a tappable link instead", () => {
      const messages = render("![photo](http://example.com/p.jpg)");
      expect(ofType(messages, "image")).toEqual([]);
      expect(first(blocksOf(first(messages)))).toMatchObject({
        action: { type: "uri", uri: "http://example.com/p.jpg" },
        text: "photo",
        type: "text",
      });
    });

    it.each(["gif", "webp", "svg", "avif"])(
      "links to a .%s image rather than showing a blank one",
      (extension) => {
        const url = `https://example.com/animation.${extension}`;
        const messages = render(`![anim](${url})`);
        expect(ofType(messages, "image")).toEqual([]);
        expect(actionsIn(messages).map((action) => action.uri)).toEqual([url]);
      }
    );

    it("keeps only the description of an inline data image", () => {
      const messages = render(
        "![a tiny pixel](data:image/png;base64,iVBORw0KGgo=)"
      );
      expect(ofType(messages, "image")).toEqual([]);
      expect(actionsIn(messages)).toEqual([]);
      expect(textOf(first(blocksOf(first(messages))))).toBe("a tiny pixel");
    });

    it(`does not show an image whose URL is over ${IMAGE_URL_LIMIT} characters`, () => {
      const url = `https://example.com/${"a".repeat(IMAGE_URL_LIMIT)}.png`;
      const messages = render(`![huge](${url})`);
      expect(ofType(messages, "image")).toEqual([]);
      expect(actionsIn(messages)).toEqual([]);
      expect(textOf(first(blocksOf(first(messages))))).toBe(`huge (${url})`);
    });

    it("shows an image whose URL is too long to open but not to display", () => {
      const url = `https://example.com/${"a".repeat(1500)}.png`;
      const block = renderBlock(`![](${url})`);
      expect(block).toMatchObject({ type: "image", url });
      expect(block.action).toBeUndefined();
    });

    it("opens the link around a linked image", () => {
      const block = renderBlock(
        "[![Report cover](https://example.com/cover.png)](https://example.com/report)"
      );
      const image = first(ofType(block, "image"));
      expect(image.url).toBe("https://example.com/cover.png");
      expect(actionOf(image).uri).toBe("https://example.com/report");
      expect(textOf(block)).toBe("Report cover");
    });

    it("reads an image among text as a link to it", () => {
      const block = renderBlock(
        "Look: ![diagram](https://example.com/d.png) here"
      );
      expect(ofType(block, "image")).toEqual([]);
      expect(actionOf(first(ofType(block, "button")))).toEqual({
        label: "diagram",
        type: "uri",
        uri: "https://example.com/d.png",
      });
    });

    it("percent-encodes Thai image URLs", () => {
      const image = renderBlock("![](https://example.com/รูป.png)");
      expect(image.url).toBe(
        `https://example.com/${encodeURIComponent("รูป")}.png`
      );
    });
  });

  describe("lists", () => {
    it("renders bullets in a fixed marker column beside the content", () => {
      const rows = rowsOf(renderBlock("- one\n- two"));
      expect(rows).toHaveLength(2);
      for (const [index, row] of rows.entries()) {
        expect(row).toMatchObject({ layout: "horizontal", type: "box" });
        const [marker, content] = childrenOf(row);
        expect(marker).toMatchObject({
          flex: 0,
          layout: "vertical",
          width: "16px",
        });
        expect(content).toMatchObject({ flex: 1, layout: "vertical" });
        expect(markerOf(row)).toBe("•");
        expect(textOf(content as LineFlexComponent)).toBe(
          ["one", "two"][index]
        );
      }
    });

    it("numbers ordered lists from their start", () => {
      const rows = rowsOf(renderBlock("3. three\n4. four"));
      expect(rows.map(markerOf)).toEqual(["3.", "4."]);
      expect(childrenOf(first(rows))[0]?.width).toBe("18px");
    });

    it("widens the marker column for longer numbers", () => {
      const rows = rowsOf(renderBlock("9. nine\n10. ten"));
      expect(rows.map(markerOf)).toEqual(["9.", "10."]);
      for (const row of rows) {
        expect(childrenOf(row)[0]?.width).toBe("27px");
      }
    });

    it("indents nested lists inside the content column, with their own bullets", () => {
      const rows = rowsOf(renderBlock("- a\n  - b\n    - c"));
      expect(rows).toHaveLength(1);
      const content = at(childrenOf(first(rows)), 1);
      const [text, nested] = childrenOf(content);
      expect(textOf(text as LineFlexComponent)).toBe("a");
      const nestedRows = rowsOf(nested as LineFlexComponent);
      expect(nestedRows.map(markerOf)).toEqual(["◦"]);
      const deepest = at(childrenOf(at(childrenOf(first(nestedRows)), 1)), 1);
      expect(rowsOf(deepest).map(markerOf)).toEqual(["▪"]);
    });

    it("shows task list checkboxes", () => {
      const rows = rowsOf(renderBlock("- [ ] todo\n- [x] done"));
      expect(rows.map(markerOf)).toEqual(["☐", "☑"]);
    });

    it("keeps every block of a list item", () => {
      const rows = rowsOf(
        renderBlock("1. First paragraph.\n\n   Second paragraph.\n2. Next")
      );
      expect(childrenOf(at(childrenOf(first(rows)), 1)).map(textOf)).toEqual([
        "First paragraph.",
        "Second paragraph.",
      ]);
    });

    it("renders Thai list items unchanged", () => {
      const rows = rowsOf(renderBlock("- ข้อหนึ่ง\n- ข้อสอง"));
      expect(rows.map((row) => textOf(at(childrenOf(row), 1)))).toEqual([
        "ข้อหนึ่ง",
        "ข้อสอง",
      ]);
    });
  });

  describe("blockquotes", () => {
    it("draws a thin colored bar beside the quoted blocks", () => {
      const block = renderBlock("> quoted **text**\n>\n> second");
      expect(block).toMatchObject({ layout: "horizontal", type: "box" });
      const [bar, body] = childrenOf(block);
      expect(bar).toEqual({
        backgroundColor: COLOR_QUOTE_BAR,
        contents: [],
        flex: 0,
        layout: "vertical",
        type: "box",
        width: "3px",
      });
      expect(body).toMatchObject({ flex: 1, layout: "vertical" });
      expect(childrenOf(body as LineFlexComponent).map(textOf)).toEqual([
        "quoted text",
        "second",
      ]);
    });

    it("nests quotes and keeps lists and code inside them", () => {
      const block = renderBlock(
        "> outer\n>\n> > inner\n>\n> - item\n>\n> ```\n> code\n> ```"
      );
      const body = at(childrenOf(block), 1);
      const [outer, inner, list, code] = childrenOf(body);
      expect(textOf(outer as LineFlexComponent)).toBe("outer");
      expect(childrenOf(inner as LineFlexComponent)[0]?.backgroundColor).toBe(
        COLOR_QUOTE_BAR
      );
      expect(rowsOf(list as LineFlexComponent).map(markerOf)).toEqual(["•"]);
      expect(code?.backgroundColor).toBe(COLOR_CODE_BACKGROUND);
    });
  });

  describe("code blocks", () => {
    it("renders a shaded, rounded, padded panel with the language on top", () => {
      const block = renderBlock("```ts\nconst a = 1;\n  indented();\n```");
      expect(block).toMatchObject({
        backgroundColor: COLOR_CODE_BACKGROUND,
        cornerRadius: "md",
        layout: "vertical",
        paddingAll: "md",
        type: "box",
      });
      expect(childrenOf(block)).toEqual([
        {
          color: COLOR_MUTED,
          size: "xxs",
          text: "ts",
          type: "text",
          wrap: true,
        },
        {
          size: "xs",
          text: "const a = 1;\n  indented();",
          type: "text",
          wrap: true,
        },
      ]);
    });

    it("leaves the language label out when there is none", () => {
      const block = renderBlock("```\nplain\n```");
      expect(childrenOf(block)).toEqual([
        { size: "xs", text: "plain", type: "text", wrap: true },
      ]);
    });

    it("keeps Markdown inside code verbatim", () => {
      const block = renderBlock("```md\n**not bold** [x](y)\n```");
      expect(codeOf(block)).toBe("**not bold** [x](y)");
    });

    it("shortens a very long language label", () => {
      const block = renderBlock(`\`\`\`${"x".repeat(100)}\ncode\n\`\`\``);
      const label = first(childrenOf(block)).text as string;
      expect(label).toBe(`${"x".repeat(31)}…`);
    });
  });

  describe("tables", () => {
    it("renders a narrow table as a grid with a bold header row", () => {
      const block = renderBlock(
        "| Name | Qty |\n|---|---|\n| **Apple** | 3 |\n| Banana | 12 |"
      );
      const grid = first(childrenOf(block));
      const rows = childrenOf(grid).filter((row) => row.type === "box");
      expect(rows).toHaveLength(3);
      expect(ofType(grid, "separator")).toHaveLength(2);
      expect(
        rows.map((row) => childrenOf(row).map((cell) => cell.text))
      ).toEqual([
        ["Name", "Qty"],
        ["Apple", "3"],
        ["Banana", "12"],
      ]);
      for (const cell of childrenOf(first(rows))) {
        expect(cell).toMatchObject({ flex: 1, size: "xs", weight: "bold" });
      }
      for (const cell of childrenOf(at(rows, 1))) {
        expect(cell.weight).toBeUndefined();
      }
    });

    it("renders empty cells as a space, never as empty text", () => {
      const block = renderBlock("| a | b |\n|---|---|\n|  | x |");
      expect(ofType(block, "text").map((text) => text.text)).toEqual([
        "a",
        "b",
        " ",
        "x",
      ]);
    });

    it("renders a wide table as one block of labeled values per row", () => {
      const block = renderBlock(
        "| a | b | c | d | e |\n|---|---|---|---|---|\n| 1 | 2 | 3 | 4 | 5 |\n| 6 | 7 | 8 | 9 | 0 |"
      );
      const rows = childrenOf(block).filter((row) => row.type === "box");
      expect(rows).toHaveLength(2);
      expect(childrenOf(first(rows)).map(textOf)).toEqual([
        "a: 1",
        "b: 2",
        "c: 3",
        "d: 4",
        "e: 5",
      ]);
    });

    it("keeps the header of a wide table that has no rows", () => {
      const block = renderBlock("| a | b | c | d | e |\n|---|---|---|---|---|");
      expect(first(childrenOf(block))).toMatchObject({
        size: "xs",
        text: "a | b | c | d | e",
        weight: "bold",
      });
    });

    it("renders Thai cells unchanged", () => {
      const block = renderBlock(
        "| สินค้า | ราคา |\n|---|---|\n| กาแฟ | 50 บาท |"
      );
      expect(ofType(block, "text").map((text) => text.text)).toEqual([
        "สินค้า",
        "ราคา",
        "กาแฟ",
        "50 บาท",
      ]);
    });
  });

  describe("rules", () => {
    it("renders a thematic break between blocks as a separator", () => {
      const blocks = renderBlocks("above\n\n---\n\nbelow");
      expect(blocks.map((block) => block.type)).toEqual([
        "text",
        "separator",
        "text",
      ]);
    });

    it("drops rules at the start and end of a bubble", () => {
      const blocks = renderBlocks("---\n\nonly\n\n***");
      expect(blocks.map(textOf)).toEqual(["only"]);
    });
  });

  describe("altText", () => {
    it("defaults to the plain text the Markdown reads as", () => {
      const markdown =
        "# Title\n\nSome **bold** and [a link](https://example.com).\n\n- one\n- two";
      const [message] = render(markdown);
      expect(message?.altText).toBe(
        "Title\n\nSome bold and a link (https://example.com).\n\n• one\n• two"
      );
      expect(message?.altText).toBe(markdownToLineText(markdown));
    });

    it(`truncates to ${FLEX_ALT_TEXT_LIMIT} characters`, () => {
      const [message] = render("word ".repeat(1000));
      expect(message?.altText).toHaveLength(FLEX_ALT_TEXT_LIMIT);
      expect(message?.altText.endsWith("…")).toBe(true);
    });

    it("never cuts Thai altText inside a character cluster", () => {
      const text = `ก${"ที่นี่".repeat(600)}`;
      const [message] = render(text);
      const altText = message?.altText ?? "";
      expect(altText.endsWith("…")).toBe(true);
      expect(altText.length).toBeLessThanOrEqual(FLEX_ALT_TEXT_LIMIT);
      expect(text.startsWith(altText.slice(0, -1))).toBe(true);
      expect(graphemeBoundaries(text).has(altText.length - 1)).toBe(true);
    });

    it("uses options.altText on every message, converting emoji", () => {
      const messages = render(`\`\`\`\n${codeLines(100_000)}\n\`\`\``, {
        altText: "Your report {{emoji:thumbs_up}}",
      });
      expect(messages.length).toBeGreaterThan(1);
      for (const message of messages) {
        expect(message.altText).toBe(
          convertLineEmoji("Your report {{emoji:thumbs_up}}")
        );
      }
    });

    it(`truncates options.altText to ${FLEX_ALT_TEXT_LIMIT} characters`, () => {
      const [message] = render("hi", { altText: "x".repeat(5000) });
      expect(message?.altText).toBe(`${"x".repeat(FLEX_ALT_TEXT_LIMIT - 1)}…`);
    });

    it("ignores a blank options.altText", () => {
      expect(first(render("hello", { altText: "  \n " })).altText).toBe(
        "hello"
      );
      expect(first(render("hello", { altText: "" })).altText).toBe("hello");
    });

    it("gives each message of a long answer the text of its own bubble", () => {
      const code = codeLines(100_000);
      const messages = render(`\`\`\`\n${code}\n\`\`\``);
      expect(messages.length).toBeGreaterThan(1);
      for (const message of messages) {
        const chunk = codeOf(first(codePanels([message])));
        expect(
          chunk.startsWith(message.altText.replace(TRAILING_ELLIPSIS, ""))
        ).toBe(true);
      }
      expect(at(messages, 1).altText).not.toBe(first(messages).altText);
    });

    it("falls back to the URL for an answer that is only an image", () => {
      expect(first(render("![](https://example.com/a.png)")).altText).toBe(
        "https://example.com/a.png"
      );
    });

    it("never sends an empty altText, even for blank table cells", () => {
      const [message] = render("| |\n|---|\n| |");
      expect(message?.altText).toBe("…");
    });
  });

  describe("bubble size", () => {
    it("splits a 100 KB code block into chunks that fit and rejoin exactly", () => {
      const code = codeLines(100_000);
      expect(code.length).toBeGreaterThanOrEqual(100_000);
      const messages = render(`\`\`\`ts\n${code}\n\`\`\``);
      expect(messages.length).toBeGreaterThanOrEqual(4);

      const panels = codePanels(messages);
      expect(panels).toHaveLength(messages.length);
      for (const [index, message] of messages.entries()) {
        // One chunk per message, each labeled with the language.
        expect(blocksOf(message)).toEqual([at(panels, index)]);
        expect(first(childrenOf(at(panels, index))).text).toBe("ts");
      }
      // Chunks end at line breaks, and only the line break is dropped.
      expect(panels.map(codeOf).join("\n")).toBe(code);
    });

    it("hard-cuts a single 100 KB line without losing a character", () => {
      const code = "x".repeat(100_000);
      const messages = render(`\`\`\`\n${code}\n\`\`\``);
      expect(messages.length).toBeGreaterThan(1);
      expect(codePanels(messages).map(codeOf).join("")).toBe(code);
    });

    it("splits Thai code between words, never inside a character cluster", () => {
      const code = "ภาษาไทยไม่มีช่องว่างระหว่างคำ".repeat(4000);
      const messages = render(`\`\`\`\n${code}\n\`\`\``);
      expect(messages.length).toBeGreaterThan(1);
      const chunks = codePanels(messages).map(codeOf);
      expect(chunks.join("")).toBe(code);
      for (const chunk of chunks) {
        expect(chunk).not.toMatch(THAI_COMBINING_MARK);
      }
    });

    it.each([
      ["quotes and backslashes", '"\\'],
      ["control characters", "\u0001"],
      ["tabs and newlines", "a\t\n"],
      ["Thai", "ไทย"],
    ])(
      "measures JSON escapes, so code full of %s still fits",
      (_name, unit) => {
        const code = `${unit.repeat(40_000)}x`;
        const messages = render(`\`\`\`\n${code}\n\`\`\``);
        expect(messages.length).toBeGreaterThan(1);
        // Only line breaks at chunk boundaries are dropped.
        expect(
          codePanels(messages).map(codeOf).join("").replaceAll("\n", "")
        ).toBe(code.replaceAll("\n", ""));
      }
    );

    it("splits a huge paragraph between words", () => {
      const messages = render("word ".repeat(30_000));
      expect(messages.length).toBeGreaterThan(1);
      const chunks = messages.map((message) =>
        textOf(first(blocksOf(message)))
      );
      for (const chunk of chunks) {
        expect(chunk).toMatch(WORDS_ONLY);
      }
      expect(chunks.join(" ")).toBe("word ".repeat(30_000).trim());
    });

    it("splits a huge Thai paragraph between words", () => {
      const text = "ภาษาไทยไม่มีช่องว่าง".repeat(3000);
      const messages = render(text);
      expect(messages.length).toBeGreaterThan(1);
      const chunks = messages.map((message) =>
        textOf(first(blocksOf(message)))
      );
      expect(chunks.join("")).toBe(text);
      for (const chunk of chunks) {
        expect(chunk.startsWith("ภาษา")).toBe(true);
      }
    });

    it("splits a long table by rows, repeating the header in every piece", () => {
      const rows = Array.from(
        { length: 2000 },
        (_, index) => `| ${index} | value ${index} | ข้อมูล ${index} |`
      );
      const messages = render(
        `| id | value | หมายเหตุ |\n|---|---|---|\n${rows.join("\n")}`
      );
      expect(messages.length).toBeGreaterThan(1);

      const ids: string[] = [];
      for (const message of messages) {
        const grid = first(childrenOf(first(blocksOf(message))));
        const gridRows = childrenOf(grid).filter((row) => row.type === "box");
        expect(childrenOf(first(gridRows)).map((cell) => cell.text)).toEqual([
          "id",
          "value",
          "หมายเหตุ",
        ]);
        for (const row of gridRows.slice(1)) {
          ids.push(first(childrenOf(row)).text as string);
        }
      }
      expect(ids).toEqual(
        Array.from({ length: 2000 }, (_, index) => `${index}`)
      );
    });

    it("splits a long list by items, numbering on across messages", () => {
      const items = Array.from(
        { length: 1500 },
        (_, index) =>
          `${index + 1}. item **${index + 1}** [link](https://example.com/${index})`
      );
      const messages = render(items.join("\n"));
      expect(messages.length).toBeGreaterThan(1);
      const markers = messages.flatMap((message) =>
        blocksOf(message).flatMap((block) => rowsOf(block).map(markerOf))
      );
      expect(markers).toEqual(
        Array.from({ length: 1500 }, (_, index) => `${index + 1}.`)
      );
    });

    it("continues one huge list item across messages without repeating its marker", () => {
      const messages = render(`7. ${"long ".repeat(12_000)}\n8. next`);
      expect(messages.length).toBeGreaterThan(1);
      const rows = messages.flatMap((message) =>
        blocksOf(message).flatMap((block) => rowsOf(block))
      );
      expect(rows.map(markerOf)).toEqual([
        "7.",
        ...Array.from({ length: rows.length - 2 }, () => ""),
        "8.",
      ]);
      // Hidden markers still size the column, so the pieces line up.
      for (const row of rows) {
        expect(first(childrenOf(row)).width).toBe("18px");
      }
    });

    it("splits a nested list that overflows inside one item", () => {
      const nested = Array.from(
        { length: 1500 },
        (_, index) => `   - nested ${index}`
      );
      const messages = render(`1. parent\n${nested.join("\n")}`);
      expect(messages.length).toBeGreaterThan(1);
      const text = messages
        .map((message) => blocksOf(message).map(textOf).join(""))
        .join("");
      for (const index of [0, 749, 1499]) {
        expect(text).toContain(`nested ${index}`);
      }
      const markers = ofType(messages, "text").map((node) => node.text);
      expect(markers.filter((marker) => marker === "1.")).toHaveLength(1);
      // Every piece still renders the nested list one level in.
      expect(markers.filter((marker) => marker === "◦")).toHaveLength(1500);
      expect(markers).not.toContain("•");
    });

    it("splits a long blockquote, keeping the bar on every piece", () => {
      const paragraphs = Array.from(
        { length: 400 },
        (_, index) => `> paragraph ${index} ${"text ".repeat(20)}`
      );
      const messages = render(paragraphs.join("\n>\n"));
      expect(messages.length).toBeGreaterThan(1);
      for (const message of messages) {
        for (const block of blocksOf(message)) {
          expect(first(childrenOf(block)).backgroundColor).toBe(
            COLOR_QUOTE_BAR
          );
        }
      }
    });

    it("moves a heading to the next bubble with the block it introduces", () => {
      const messages = render(
        `${"a ".repeat(14_500)}\n\n## Next section\n\n${"b ".repeat(2000)}`
      );
      expect(messages).toHaveLength(2);
      expect(blocksOf(first(messages))).toHaveLength(1);
      expect(blocksOf(at(messages, 1)).map((block) => block.weight)).toEqual([
        "bold",
        undefined,
      ]);
      expect(textOf(first(blocksOf(at(messages, 1))))).toBe("Next section");
    });

    it("never opens or closes a bubble with a rule", () => {
      const messages = render(
        `${"a ".repeat(14_500)}\n\n---\n\n${"b ".repeat(2000)}`
      );
      expect(messages).toHaveLength(2);
      for (const message of messages) {
        expect(blocksOf(message).map((block) => block.type)).toEqual(["text"]);
      }
    });

    it("packs small blocks together rather than one per message", () => {
      const markdown = Array.from(
        { length: 40 },
        (_, index) => `## Part ${index}\n\nText ${index}.`
      ).join("\n\n");
      const messages = render(markdown);
      expect(messages).toHaveLength(1);
      expect(blocksOf(first(messages))).toHaveLength(80);
    });

    describe("blocks that would never shrink", () => {
      const label = "l".repeat(40_000);

      it("survives a code block whose language label alone fills a bubble", () => {
        const messages = render(`\`\`\`${label}\nab\n\`\`\``);
        expect(codeOf(first(codePanels(messages)))).toBe("ab");
      });

      it("survives the same block inside a list item and a quote", () => {
        render(`- item\n\n  \`\`\`${label}\n  ab\n  \`\`\``);
        render(`> quote\n>\n> \`\`\`${label}\n> ab\n> \`\`\``);
      });

      it("falls back to plain text for a footnote whose label fills a bubble", () => {
        const ast: Root = {
          children: [
            {
              children: [
                {
                  children: [{ type: "text", value: "ab" }],
                  type: "paragraph",
                },
              ],
              identifier: label,
              label,
              type: "footnoteDefinition",
            },
          ],
          type: "root",
        };
        const messages = render(ast);
        expect(messages.length).toBeGreaterThan(1);
      });
    });
  });

  describe("every block type together", () => {
    it("renders a full answer in Thai and English within LINE's limits", () => {
      const markdown = [
        "# สรุปยอดขาย Q3",
        "ยอดขาย **เพิ่มขึ้น 12%** เมื่อเทียบกับไตรมาสก่อน ~~ลดลง~~ ดู [รายงานฉบับเต็ม](https://example.com/รายงาน) และ `npm run report`",
        "## รายละเอียด",
        "| สินค้า | ยอดขาย | เปลี่ยนแปลง |\n|---|---|---|\n| กาแฟ | 1,200 | +5% |\n| ชา | 800 | -2% |",
        "1. ตรวจสอบสต็อก\n   - [x] คลังกรุงเทพ\n   - [ ] คลังเชียงใหม่\n2. ส่งรายงาน",
        "> หมายเหตุ: ตัวเลขยังไม่รวมภาษี",
        "```sql\nSELECT sku, SUM(qty) FROM sales GROUP BY sku;\n```",
        "---",
        "![กราฟ](https://example.com/chart.png)",
        "ติดต่อ [ฝ่ายขาย](tel:+6621234567) หรือ <sales@example.com>[^1]",
        "[^1]: ทำการ จ.–ศ.",
      ].join("\n\n");
      const messages = render(markdown);
      expect(messages).toHaveLength(1);
      const types = new Set(
        componentsOf(messages).map((component) => component.type)
      );
      expect([...types].sort()).toEqual([
        "box",
        "button",
        "image",
        "separator",
        "span",
        "text",
      ]);
      expect(first(messages).altText.startsWith("สรุปยอดขาย Q3")).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// markdownToFlexComponents (card text)
// ---------------------------------------------------------------------------

/** Emphasis, strikethrough, and inline code markers. */
const INLINE_MARKERS = /[*_~`]/;

describe("markdownToFlexComponents", () => {
  /** Every component of every tree, depth first, spans included. */
  const allOf = (components: readonly LineFlexComponent[]) =>
    components.flatMap((component) => [...walk(component)]);

  it("renders text without Markdown as one plain text component", () => {
    expect(markdownToFlexComponents("ยอดรวม 1,250 บาท")).toEqual([
      { size: "sm", text: "ยอดรวม 1,250 บาท", type: "text", wrap: true },
    ]);
  });

  it.each([
    ["empty", ""],
    ["blank", "  \n\n\t"],
  ])("renders %s input as nothing", (_name, markdown) => {
    expect(markdownToFlexComponents(markdown)).toEqual([]);
  });

  it("renders **bold**, _italic_, ~~strike~~, and `code` as spans, never as markers", () => {
    const markdown = "**ยอดรวม** _ด่วน_ ~~1,500~~ `THAI50`";
    const components = markdownToFlexComponents(markdown);
    expect(components).toHaveLength(1);

    const text = first(components);
    expect(spanWith(text, "ยอดรวม").weight).toBe("bold");
    expect(spanWith(text, "ด่วน").style).toBe("italic");
    expect(spanWith(text, "1,500").decoration).toBe("line-through");
    expect(spanWith(text, "THAI50").color).toBe(COLOR_INLINE_CODE);
    for (const node of allOf(components)) {
      expect(String(node.text ?? "")).not.toMatch(INLINE_MARKERS);
    }
    // The same words the text fallback shows.
    expect(textOf(text)).toBe(markdownToLineText(markdown));
  });

  it("styles Thai emphasis written inside a word without splitting a cluster", () => {
    const text = first(markdownToFlexComponents("**ยอดรวม**ทั้งหมด *ด่วน*ครับ"));
    expect(spansOf(text).map((span) => span.text)).toEqual([
      "ยอดรวม",
      "ทั้งหมด ",
      "ด่วน",
      "ครับ",
    ]);
    expect(spanWith(text, "ยอดรวม").weight).toBe("bold");
    expect(spanWith(text, "ด่วน").style).toBe("italic");
    for (const span of spansOf(text)) {
      expect(String(span.text)).not.toMatch(THAI_COMBINING_MARK);
    }
  });

  it("bolds every span with `bold`, keeping italic", () => {
    const text = first(
      markdownToFlexComponents("Pay **now** or _later_", { bold: true })
    );
    expect(text.weight).toBe("bold");
    for (const span of spansOf(text)) {
      expect(span.weight).toBe("bold");
    }
    expect(spanWith(text, "later").style).toBe("italic");
  });

  it("colors text and headings with `color`, while code and links keep their own", () => {
    const components = markdownToFlexComponents(
      "## สรุป\n\nDue **today**, ref `A-1` ดู [เงื่อนไข](https://example.com/terms)",
      { color: COLOR_MUTED }
    );
    expect(components).toHaveLength(2);
    expect(at(components, 0)).toMatchObject({
      color: COLOR_MUTED,
      text: "สรุป",
      weight: "bold",
    });

    // The paragraph's text, then a button that opens its link.
    const paragraph = at(components, 1);
    const text = first(ofType(paragraph, "text"));
    expect(spanWith(text, "Due ").color).toBe(COLOR_MUTED);
    expect(spanWith(text, "today")).toMatchObject({
      color: COLOR_MUTED,
      weight: "bold",
    });
    expect(spanWith(text, "A-1").color).toBe(COLOR_INLINE_CODE);
    expect(spanWith(text, "เงื่อนไข").color).toBe(COLOR_LINK);
    expect(actionOf(first(ofType(paragraph, "button")))).toMatchObject({
      label: "เงื่อนไข",
      type: "uri",
      uri: "https://example.com/terms",
    });
  });

  it("sizes paragraphs with `size`, sm by default", () => {
    expect(first(markdownToFlexComponents("**a** b")).size).toBe("sm");

    const text = first(markdownToFlexComponents("**a** b", { size: "md" }));
    expect(text.size).toBe("md");
    for (const span of spansOf(text)) {
      expect(span.size).toBe("md");
    }
  });

  it("converts emoji placeholders to Unicode", () => {
    const text = first(
      markdownToFlexComponents("Done {{emoji:thumbs_up}} **ขอบคุณ**")
    );
    expect(textOf(text)).toBe(
      `Done ${convertLineEmoji("{{emoji:thumbs_up}}")} ขอบคุณ`
    );
  });

  it("renders the blocks markdownToFlex renders for the same Markdown", () => {
    const markdown = [
      "## สรุป",
      "**ยอดรวม** _1,250_ บาท ~~1,500~~ `THAI50`",
      "- ข้อ 1\n- ข้อ 2",
      "> หมายเหตุ",
      "```\ncode\n```",
      "| สินค้า | ราคา |\n|---|---|\n| กาแฟ | 60 |",
    ].join("\n\n");
    expect(markdownToFlexComponents(markdown)).toEqual(renderBlocks(markdown));
  });

  it("emits only components LINE accepts, in any style", () => {
    const components = markdownToFlexComponents(
      "# หัวข้อ\n\n**ยอดรวม** ดู [เงื่อนไข](https://example.com/เงื่อนไข) ![รูป](https://example.com/a.png)\n\n- [โทร](<tel:+66 2 123 4567>)",
      { bold: true, color: COLOR_MUTED, size: "xs" }
    );
    expect(components.length).toBeGreaterThan(0);
    for (const node of allOf(components)) {
      expectValidComponent(node);
    }
    // Links open the encoded URI the shared rules make (limits.ts).
    const uris = allOf(components)
      .filter((node) => node.action !== undefined)
      .map((node) => actionOf(node).uri);
    expect(uris).toContain(new URL("https://example.com/เงื่อนไข").href);
    expect(uris).toContain("tel:+6621234567");
  });
});
