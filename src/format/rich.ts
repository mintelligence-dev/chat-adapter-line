/**
 * Markdown → Flex Message rendering for AI-style answers.
 *
 * A LINE text message flattens structure: a table loses its grid, code loses
 * its panel, and a link is a URL to copy by hand. When an answer depends on
 * that structure it renders as Flex bubbles instead — sized headings, styled
 * inline spans, tappable links, code panels, and real tables — while casual
 * chat stays plain text (see {@link shouldRenderFlex}).
 *
 * A bubble's JSON may not exceed 30 KB, so blocks are packed into as many
 * bubbles as they need and each bubble is its own Flex message. A carousel
 * would scroll sideways and cap the whole answer at 50 KB. A block too large
 * for one bubble is split by its structure: code by lines, tables by rows
 * with the header repeated, lists by items, quotes by their blocks.
 *
 * Everything emitted stays inside what the Messaging API accepts: no empty
 * text, button labels of at most 40 characters, URI actions of at most 1,000
 * characters on the schemes LINE opens, https-only images, and an altText of
 * 1 to 1,500 characters. The limits and URL rules come from `limits.ts`,
 * which cards and native messages share, so all three agree on what LINE can
 * open and show.
 *
 * {@link markdownToFlexComponents} renders a short snippet — the text of a
 * card — with the same block and inline rendering.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#flex-message
 */

import {
  type Blockquote,
  type Code,
  type Content,
  getNodeChildren,
  getNodeValue,
  type Link,
  type List,
  type ListItem,
  type MdastTable,
  type Nodes,
  type Paragraph,
  parseMarkdown,
  type Root,
  type TableCell,
  walkAst,
} from "chat";
import {
  ALT_TEXT_LIMIT,
  FLEX_ACTION_LABEL_LIMIT,
  toActionUri,
  toFlexImageUrl,
} from "../limits";
import type {
  LineFlexBubble,
  LineFlexComponent,
  LineFlexMessage,
  LineMarkdownRendering,
  LineUriAction,
} from "../types";
import {
  COLOR_CODE_BACKGROUND,
  COLOR_LINK,
  COLOR_MUTED,
  FLEX_BUBBLE_BYTES_LIMIT,
  type FlexTextStyle,
  flexBox,
  flexBubble,
  flexButton,
  flexByteSize,
  flexImage,
  flexRichText,
  flexSeparator,
  flexSpan,
  flexTable,
  flexText,
  truncate,
} from "./flex";
import {
  collectDefinitions,
  convertLineEmoji,
  htmlToPlainText,
  isBareUrl,
  LineFormatConverter,
  listItemMarker,
} from "./markdown";
import { splitText } from "./text";

/** Options for {@link markdownToFlex}. */
export interface MarkdownToFlexOptions {
  /**
   * Notification and chat-list text for every message, truncated to LINE's
   * 1,500-character limit. Defaults to the plain text of each bubble.
   */
  altText?: string;
}

/** Base text style for {@link markdownToFlexComponents}. */
export interface MarkdownFlexStyle {
  /** Bold every run, as a card's `bold` text style does. */
  bold?: boolean;
  /**
   * Color of the text, such as `COLOR_MUTED` for a card's `muted` text style.
   * Inline code and links keep their own colors.
   */
  color?: string;
  /** Flex text size of paragraphs and list items. @default "sm" */
  size?: string;
}

/** Inline code color. Spans cannot carry a background, so color marks code. */
export const COLOR_INLINE_CODE = "#c7254e";

/** The thin bar beside a blockquote. */
export const COLOR_QUOTE_BAR = "#06c755";

/**
 * Most link buttons under one paragraph or table. A design choice, not a
 * LINE limit: it keeps a link-heavy answer from turning into a wall of
 * buttons. Further links show their URL as text.
 */
export const LINK_BUTTON_LIMIT = 3;

/** Scheme prefixes dropped when a URL is shown as a label. */
const DISPLAY_SCHEME = /^(?:https?:\/\/|tel:)/i;
const TRAILING_SLASHES = /\/+$/;
const WHITESPACE_RUN = /\s+/g;
const DATA_URI = /^data:/i;

/** The widest bubble: long answers read best with the most room per line. */
const BUBBLE_SIZE: NonNullable<LineFlexBubble["size"]> = "giga";

/** Heading text sizes by depth; h3 and deeper share the last. */
const HEADING_SIZES = ["lg", "md", "sm"] as const;

/** Bars and marker columns, in pixels. */
const QUOTE_BAR_WIDTH = "3px";
const MARKER_MIN_WIDTH = 16;
const MARKER_CHAR_WIDTH = 9;

/**
 * Longest code language label shown. A display choice, not a LINE limit: the
 * label repeats on every piece of a split code block, so it must stay small
 * for the pieces to shrink.
 */
const CODE_LANGUAGE_LIMIT = 32;

/** Images have unknown proportions; 4:3 suits screenshots and photos alike. */
const IMAGE_ASPECT_RATIO = "4:3";

/** Fallback altText when a bubble holds no text at all, such as blank cells. */
const EMPTY_ALT_TEXT = "…";

/** Chunks of a split block aim this far under the budget, so most fit first time. */
const SPLIT_HEADROOM = 0.9;

/** Room reserved for the boxes that wrap a container's children. */
const CONTAINER_ALLOWANCE = 512;

/**
 * Worst-case JSON bytes per UTF-16 code unit: a control character escapes to
 * `\u00XX`. Chunking plain text by this ratio fits a bubble without measuring.
 */
const MAX_JSON_BYTES_PER_UNIT = 6;

const converter = new LineFormatConverter();

type FootnoteDefinition = Extract<Nodes, { type: "footnoteDefinition" }>;
type Heading = Extract<Nodes, { type: "heading" }>;
type Image = Extract<Nodes, { type: "image" }>;
type PhrasingContent = Paragraph["children"][number];

/** Text style for a run of blocks. */
interface BlockStyle {
  bold?: boolean;
  color?: string;
  size: string;
}

const BODY: BlockStyle = { size: "sm" };
const NOTE: BlockStyle = { color: COLOR_MUTED, size: "xs" };

/** State threaded through rendering. */
interface RenderContext {
  /** Nesting depth of the next list rendered, for its bullet glyph. */
  listDepth: number;
  style: BlockStyle;
}

const ROOT_CONTEXT: RenderContext = { listDepth: 0, style: BODY };

/** A rendered block that fits one bubble on its own. */
interface Unit {
  bytes: number;
  component: LineFlexComponent;
  /** The block, or the piece of a split block, it was rendered from. */
  node: Content;
}

/** Bubble JSON around its body components: `{"body":{"contents":[…],…},…}`. */
const BUBBLE_BASE_BYTES = (() => {
  const sample = flexText(" ");
  return (
    flexByteSize(flexBubble({ body: [sample], size: BUBBLE_SIZE })) -
    flexByteSize(sample)
  );
})();

/** Largest component that fits a bubble by itself. */
const UNIT_BUDGET = FLEX_BUBBLE_BYTES_LIMIT - BUBBLE_BASE_BYTES;

/** Plain-text chunk that always fits a bubble, however it escapes. */
const PLAIN_CHUNK_LIMIT = Math.floor(
  (UNIT_BUDGET - 64) / MAX_JSON_BYTES_PER_UNIT
);

/**
 * List items continued from a split item. They render without a marker and
 * share the number of the item they continue, so a long item reads as one
 * item across bubbles.
 */
const continuationItems = new WeakSet<ListItem>();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Decide whether Markdown should render as Flex bubbles.
 *
 * - `flex` — always
 * - `text` — never
 * - `auto` — when the answer holds a table, a code block, or at least two
 *   headings anywhere in the tree (inside lists and quotes too). Casual chat
 *   stays plain text, which LINE shows in its native bubble.
 *
 * @example
 * ```typescript
 * const ast = parseMarkdown(answer);
 * if (shouldRenderFlex(ast, config.markdownRendering ?? "auto")) {
 *   messages = markdownToFlex(ast);
 * }
 * ```
 */
export function shouldRenderFlex(
  ast: Root,
  mode: LineMarkdownRendering
): boolean {
  switch (mode) {
    case "flex":
      return true;
    case "text":
      return false;
    default:
      return hasRichStructure(ast);
  }
}

/**
 * Render Markdown as one or more Flex messages.
 *
 * Each message holds one bubble under LINE's 30 KB bubble limit; long
 * answers become several messages, sent in order. Delivery must batch them,
 * since a request carries at most five messages.
 *
 * altText defaults to the plain text the Markdown renders to as a text
 * message. When the answer spans several bubbles, each message gets the
 * plain text of its own bubble, so notifications read in order rather than
 * repeating the start of the answer. `options.altText` replaces it on every
 * message.
 *
 * The input AST is never modified.
 *
 * @param input - Markdown source, or an AST from `parseMarkdown`
 * @returns Flex messages in reading order; empty when nothing renders (blank
 *   input, or only a rule), in which case send the text rendering instead
 */
export function markdownToFlex(
  input: string | Root,
  options: MarkdownToFlexOptions = {}
): LineFlexMessage[] {
  const ast = prepareAst(
    typeof input === "string" ? parseMarkdown(input) : input
  );
  const units: Unit[] = [];
  for (const node of ast.children) {
    for (const unit of toUnits(node, ROOT_CONTEXT)) {
      units.push(unit);
    }
  }

  const bubbles = packBubbles(units);
  const documentText = converter.fromAst(ast);
  const fixedAltText =
    options.altText && options.altText.trim() !== ""
      ? truncate(convertLineEmoji(options.altText), ALT_TEXT_LIMIT)
      : undefined;

  return bubbles.map((group) => ({
    altText:
      fixedAltText ??
      altText(
        bubbles.length === 1
          ? documentText
          : converter.fromAst(rootOf(group.map((unit) => unit.node))),
        documentText
      ),
    contents: flexBubble({
      body: group.map((unit) => unit.component),
      size: BUBBLE_SIZE,
    }),
    type: "flex",
  }));
}

/**
 * Render a short piece of Markdown — the text of a card, say — as the Flex
 * components {@link markdownToFlex} would give the same blocks: `**bold**`,
 * `_italic_`, `~~strike~~`, and `` `code` `` become styled spans, a link
 * becomes tappable text or a button under its paragraph, and lists, quotes,
 * code blocks, and tables keep their layout. No Markdown marker is ever
 * shown; the text reads as the plain-text rendering of the same Markdown
 * does.
 *
 * Text without Markdown comes back as one plain text component. Nothing is
 * split or packed into bubbles: the caller places the components in its own
 * bubble and checks that bubble's size.
 *
 * @example
 * ```typescript
 * markdownToFlexComponents("**Total** 1,250 THB", { color: COLOR_MUTED });
 * // [{ type: "text", contents: [bold "Total", " 1,250 THB"], … }]
 * ```
 *
 * @param markdown - Markdown source; emoji placeholders become Unicode
 * @param style - Base style; headings, code, and links add their own
 * @returns Components in reading order; empty when nothing renders
 */
export function markdownToFlexComponents(
  markdown: string,
  style: MarkdownFlexStyle = {}
): LineFlexComponent[] {
  const context: RenderContext = {
    listDepth: 0,
    style: {
      bold: style.bold,
      color: style.color,
      size: style.size ?? BODY.size,
    },
  };
  return renderChildren(prepareAst(parseMarkdown(markdown)).children, context);
}

// ---------------------------------------------------------------------------
// Preparation
// ---------------------------------------------------------------------------

/**
 * Copy the AST for rendering: emoji placeholders become Unicode, and
 * reference-style links and images become ordinary ones, so every block can
 * be rendered — and split — on its own.
 */
function prepareAst(ast: Root): Root {
  const definitions = collectDefinitions(ast);
  return walkAst(structuredClone(ast), (node): Content | null => {
    switch (node.type) {
      case "definition":
        return null;
      case "linkReference": {
        const definition = definitions.get(node.identifier);
        return definition
          ? {
              children: node.children,
              title: definition.title,
              type: "link",
              url: definition.url,
            }
          : node;
      }
      case "imageReference": {
        const definition = definitions.get(node.identifier);
        return definition
          ? {
              alt: node.alt ? convertLineEmoji(node.alt) : node.alt,
              title: definition.title,
              type: "image",
              url: definition.url,
            }
          : node;
      }
      case "text":
      case "inlineCode":
      case "code":
      case "html":
        node.value = convertLineEmoji(node.value);
        return node;
      case "image":
        if (node.alt) {
          node.alt = convertLineEmoji(node.alt);
        }
        return node;
      default:
        return node;
    }
  });
}

function hasRichStructure(ast: Root): boolean {
  let headings = 0;
  const visit = (nodes: readonly Content[]): boolean => {
    for (const node of nodes) {
      if (node.type === "table") {
        return true;
      }
      if (node.type === "code" && node.value.trim() !== "") {
        return true;
      }
      if (node.type === "heading") {
        headings += 1;
        if (headings >= 2) {
          return true;
        }
      }
      if (visit(getNodeChildren(node))) {
        return true;
      }
    }
    return false;
  };
  return visit(ast.children);
}

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------

/** Render one block as a single component, or nothing when it is empty. */
function renderBlock(
  node: Content,
  context: RenderContext
): LineFlexComponent | undefined {
  switch (node.type) {
    case "paragraph":
      return renderInlineBlock(node.children, context.style);
    case "heading":
      return renderInlineBlock(
        node.children,
        headingStyle(node, context.style)
      );
    case "list":
      return renderList(node, context);
    case "blockquote":
      return renderQuote(node, context);
    case "code":
      return renderCode(node);
    case "table":
      return renderTable(node);
    case "thematicBreak":
      return flexSeparator();
    case "footnoteDefinition":
      return renderFootnote(node, context);
    case "definition":
    case "yaml":
      return undefined;
    default:
      // Raw HTML and nodes from Markdown extensions: their plain text.
      return plainTextComponent(
        converter.fromAst(rootOf([node])),
        context.style
      );
  }
}

/** Bold at a size for the depth, in the color of the text around it. */
function headingStyle(heading: Heading, around: BlockStyle): BlockStyle {
  const size =
    HEADING_SIZES[Math.min(heading.depth, HEADING_SIZES.length) - 1] ?? "sm";
  return { bold: true, color: around.color, size };
}

function plainTextComponent(
  text: string,
  style: BlockStyle
): LineFlexComponent | undefined {
  return text.trim() === "" ? undefined : flexText(text, textStyle(style));
}

function renderChildren(
  nodes: readonly Content[],
  context: RenderContext
): LineFlexComponent[] {
  const components: LineFlexComponent[] = [];
  for (const node of nodes) {
    const component = renderBlock(node, context);
    if (component) {
      components.push(component);
    }
  }
  return components;
}

/** Context for the blocks inside a list item: nested lists sit one level in. */
function itemContext(context: RenderContext): RenderContext {
  return { ...context, listDepth: context.listDepth + 1 };
}

/**
 * Render a list as rows: a fixed-width marker column and a content column.
 * Nested lists sit inside the content column, so each level is indented by
 * the marker column before it.
 */
function renderList(
  list: List,
  context: RenderContext
): LineFlexComponent | undefined {
  const markers = listMarkers(list, context.listDepth);
  const width = markerColumnWidth(markers);
  const childContext = itemContext(context);
  const rows: LineFlexComponent[] = [];

  for (const [index, item] of list.children.entries()) {
    const marker = continuationItems.has(item) ? "" : (markers[index] ?? "");
    const body = renderChildren(item.children, childContext);
    if (body.length === 0 && marker === "") {
      continue;
    }
    // Boxes may be empty (Messaging API reference, box), which keeps the
    // columns without the deprecated filler component.
    rows.push(
      flexBox(
        "horizontal",
        [
          flexBox(
            "vertical",
            marker === "" ? [] : [flexText(marker, textStyle(context.style))],
            { flex: 0, width }
          ),
          flexBox("vertical", body, { flex: 1, spacing: "sm" }),
        ],
        { spacing: "sm" }
      )
    );
  }

  return rows.length > 0
    ? flexBox("vertical", rows, { spacing: "sm" })
    : undefined;
}

/**
 * Number of every item. A continuation shares the number of the item it
 * continues, so the item after it carries on from there.
 */
function listNumbers(list: List): number[] {
  const numbers: number[] = [];
  let number = list.start ?? 1;
  for (const [index, item] of list.children.entries()) {
    if (index > 0 && !continuationItems.has(item)) {
      number += 1;
    }
    numbers.push(number);
  }
  return numbers;
}

/**
 * Marker of every item, continuations included: theirs is hidden, but it
 * still sizes the column so the pieces of a split item line up.
 */
function listMarkers(list: List, depth: number): string[] {
  const numbers = listNumbers(list);
  return list.children.map((item, index) =>
    listItemMarker(list, item, numbers[index] ?? 1, depth)
  );
}

/** Wide enough for the longest marker, so content columns line up. */
function markerColumnWidth(markers: readonly string[]): string {
  let longest = 0;
  for (const marker of markers) {
    longest = Math.max(longest, Array.from(marker).length);
  }
  return `${Math.max(MARKER_MIN_WIDTH, longest * MARKER_CHAR_WIDTH)}px`;
}

/** A quote: a thin colored bar beside the quoted blocks. */
function renderQuote(
  quote: Blockquote,
  context: RenderContext
): LineFlexComponent | undefined {
  const body = renderChildren(quote.children, context);
  if (body.length === 0) {
    return undefined;
  }
  return flexBox(
    "horizontal",
    [
      // An empty box stretches to the height of the quote beside it.
      flexBox("vertical", [], {
        backgroundColor: COLOR_QUOTE_BAR,
        flex: 0,
        width: QUOTE_BAR_WIDTH,
      }),
      flexBox("vertical", body, { flex: 1, spacing: "sm" }),
    ],
    { spacing: "md" }
  );
}

/** A code panel: shaded, rounded, small wrapping text, language on top. */
function renderCode(code: Code): LineFlexComponent | undefined {
  if (code.value.trim() === "") {
    return undefined;
  }
  const contents: LineFlexComponent[] = [];
  const language = code.lang?.trim();
  if (language) {
    contents.push(
      flexText(truncate(language, CODE_LANGUAGE_LIMIT), {
        color: COLOR_MUTED,
        size: "xxs",
      })
    );
  }
  contents.push(flexText(code.value, { size: "xs" }));
  return flexBox("vertical", contents, {
    backgroundColor: COLOR_CODE_BACKGROUND,
    cornerRadius: "md",
    paddingAll: "md",
    spacing: "sm",
  });
}

/** A table via `flexTable`; links in cells become buttons underneath. */
function renderTable(table: MdastTable): LineFlexComponent | undefined {
  const [head, ...body] = table.children;
  const context = inlineContext();
  const cellText = (cell: TableCell): string => {
    context.runs = [];
    collectRuns(cell.children, PLAIN_RUN, context);
    return runsText(context.runs);
  };

  const headers = head ? head.children.map(cellText) : [];
  const rows = body.map((row) => row.children.map(cellText));
  const components = flexTable(headers, rows);
  if (components.length === 0) {
    // `flexTable` lays a wide table out row by row, so one without rows
    // would vanish; its header still says something.
    const header = headers
      .map((cell) => cell.trim())
      .filter((cell) => cell !== "")
      .join(" | ");
    if (header === "") {
      return undefined;
    }
    components.push(flexText(header, { size: "xs", weight: "bold" }));
  }
  return flexBox("vertical", [...components, ...linkButtons(context.links)], {
    spacing: "sm",
  });
}

/** A footnote: its label beside small, muted text. */
function renderFootnote(
  footnote: FootnoteDefinition,
  context: RenderContext
): LineFlexComponent | undefined {
  const body = renderChildren(footnote.children, { ...context, style: NOTE });
  if (body.length === 0) {
    return undefined;
  }
  return flexBox(
    "horizontal",
    [
      flexBox(
        "vertical",
        [
          flexText(
            `[${footnote.label ?? footnote.identifier}]`,
            textStyle(NOTE)
          ),
        ],
        { flex: 0 }
      ),
      flexBox("vertical", body, { flex: 1, spacing: "xs" }),
    ],
    { spacing: "sm" }
  );
}

// ---------------------------------------------------------------------------
// Inline content
// ---------------------------------------------------------------------------

/** A stretch of inline text in one style. */
interface Run {
  bold: boolean;
  code: boolean;
  /** `uri` of the tappable link this run labels. */
  href?: string;
  italic: boolean;
  /** Secondary text, such as the URL of a link that cannot be tapped. */
  muted: boolean;
  strike: boolean;
  text: string;
}

type RunStyle = Omit<Run, "text">;

const PLAIN_RUN: RunStyle = {
  bold: false,
  code: false,
  italic: false,
  muted: false,
  strike: false,
};

/** A link that gets a button. */
interface LinkTarget {
  label: string;
  /** The normalized URL the button opens. */
  uri: string;
  /** The URL as written, for display: Thai hosts and paths stay readable. */
  url: string;
}

/** State threaded through one paragraph, heading, or table. */
interface InlineContext {
  /** Inside a link label: images read as their alt text, links as their label. */
  inLink: boolean;
  /** Links that get buttons, in order of first appearance. */
  links: LinkTarget[];
  runs: Run[];
}

function inlineContext(): InlineContext {
  return { inLink: false, links: [], runs: [] };
}

/**
 * Render a paragraph or heading.
 *
 * - only a link: a text component that opens it (a linked picture shows
 *   the picture)
 * - only images: Flex images
 * - anything else: styled spans, with up to {@link LINK_BUTTON_LIMIT} link
 *   buttons underneath — a span cannot carry an action of its own
 */
function renderInlineBlock(
  children: readonly PhrasingContent[],
  style: BlockStyle
): LineFlexComponent | undefined {
  const sole = soleLink(children, PLAIN_RUN);
  if (sole) {
    const component = renderLink(sole.link, sole.style, style);
    if (component) {
      return component;
    }
  }

  const visible = children.filter(isVisibleInline);
  if (visible.length > 0 && visible.every(isImage)) {
    return renderImages(visible.filter(isImage), style);
  }

  const context = inlineContext();
  collectRuns(children, PLAIN_RUN, context);
  const text = runsComponent(context.runs, style);
  const buttons = linkButtons(context.links);
  if (buttons.length === 0) {
    return text;
  }
  return flexBox("vertical", text ? [text, ...buttons] : buttons, {
    spacing: "xs",
  });
}

function isVisibleInline(node: Content): boolean {
  if (node.type === "break") {
    return false;
  }
  return node.type !== "text" || node.value.trim() !== "";
}

function isImage(node: Content): node is Image {
  return node.type === "image";
}

/**
 * The link a paragraph consists of, seen through the emphasis, strong, or
 * strikethrough wrapped around it, with the styles those add.
 */
function soleLink(
  nodes: readonly Content[],
  style: RunStyle
): { link: Link; style: RunStyle } | undefined {
  const visible = nodes.filter(isVisibleInline);
  const [only] = visible;
  if (visible.length !== 1 || !only) {
    return undefined;
  }
  switch (only.type) {
    case "link":
      return { link: only, style };
    case "strong":
      return soleLink(only.children, { ...style, bold: true });
    case "emphasis":
      return soleLink(only.children, { ...style, italic: true });
    case "delete":
      return soleLink(only.children, { ...style, strike: true });
    default:
      return undefined;
  }
}

/**
 * A block that is only a link: tapping it opens the link. A linked picture
 * shows the picture; anything else shows its label in link style. Undefined
 * when LINE cannot open the URL.
 */
function renderLink(
  link: Link,
  run: RunStyle,
  style: BlockStyle
): LineFlexComponent | undefined {
  const uri = toActionUri(link.url);
  if (!uri) {
    return undefined;
  }

  const visible = link.children.filter(isVisibleInline);
  const [only] = visible;
  if (visible.length === 1 && only?.type === "image") {
    const picture = renderPicture(only, uri);
    if (picture) {
      return picture;
    }
  }

  const label = flattenText(link.children).trim() || displayUrl(link.url);
  const component = flexText(label, {
    ...textStyle(style),
    color: COLOR_LINK,
    decoration: run.strike ? "line-through" : "underline",
    style: run.italic ? "italic" : undefined,
    weight: run.bold || style.bold ? "bold" : undefined,
  });
  component.action = uriAction(uri);
  return component;
}

function renderImages(
  images: readonly Image[],
  style: BlockStyle
): LineFlexComponent | undefined {
  const components: LineFlexComponent[] = [];
  for (const image of images) {
    const component = renderImage(image, style);
    if (component) {
      components.push(component);
    }
  }
  if (components.length <= 1) {
    return components[0];
  }
  return flexBox("vertical", components, { spacing: "md" });
}

/** An https JPEG/PNG becomes a Flex image; anything else, a link to it. */
function renderImage(
  image: Image,
  style: BlockStyle
): LineFlexComponent | undefined {
  const picture = renderPicture(image);
  if (picture) {
    return picture;
  }

  const alt = image.alt?.trim() ?? "";
  if (DATA_URI.test(image.url)) {
    // Inline data is unreadable as text; its description is all that's left.
    return plainTextComponent(alt, style);
  }
  return renderInlineBlock(
    [
      {
        children: [{ type: "text", value: alt || image.url }],
        type: "link",
        url: image.url,
      },
    ],
    style
  );
}

/**
 * A Flex image with its alt text as a caption, or undefined when LINE cannot
 * show the URL: not https, too long, or plainly not JPEG or PNG. Tapping it
 * opens `href`, by default the image itself.
 */
function renderPicture(
  image: Image,
  href?: string
): LineFlexComponent | undefined {
  const url = toFlexImageUrl(image.url);
  if (!url) {
    return undefined;
  }
  const target = href ?? toActionUri(url);
  const picture = flexImage(url, {
    aspectMode: "fit",
    aspectRatio: IMAGE_ASPECT_RATIO,
    ...(target ? { action: uriAction(target) } : {}),
  });
  const alt = image.alt?.trim() ?? "";
  if (alt === "") {
    return picture;
  }
  return flexBox(
    "vertical",
    [
      picture,
      flexText(alt, { align: "center", color: COLOR_MUTED, size: "xs" }),
    ],
    { spacing: "xs" }
  );
}

/**
 * Flatten inline nodes into styled runs, merging neighbours that share a
 * style. Links are claimed for buttons as they are met: claimed links render
 * in link style, the rest show their URL as muted text.
 */
function collectRuns(
  nodes: readonly Content[],
  style: RunStyle,
  context: InlineContext
): void {
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        addRun(context.runs, node.value, style);
        break;
      case "inlineCode":
        addRun(context.runs, node.value, { ...style, code: true });
        break;
      case "break":
        addRun(context.runs, "\n", style);
        break;
      case "strong":
        collectRuns(node.children, { ...style, bold: true }, context);
        break;
      case "emphasis":
        collectRuns(node.children, { ...style, italic: true }, context);
        break;
      case "delete":
        collectRuns(node.children, { ...style, strike: true }, context);
        break;
      case "link":
        if (context.inLink) {
          // Links cannot nest; an inner one is just more label.
          collectRuns(node.children, style, context);
        } else {
          addLink(node.url, node.children, style, context);
        }
        break;
      case "image":
        if (context.inLink) {
          // The link around it decides where a tap goes.
          addRun(context.runs, node.alt ?? "", style);
        } else {
          addImageLink(node, style, context);
        }
        break;
      case "imageReference":
        addRun(context.runs, node.alt ?? "", style);
        break;
      case "html":
        addRun(context.runs, htmlToPlainText(node.value), style);
        break;
      case "footnoteReference":
        addRun(context.runs, `[${node.label ?? node.identifier}]`, {
          ...style,
          muted: true,
        });
        break;
      default: {
        const children = getNodeChildren(node);
        if (children.length > 0) {
          collectRuns(children, style, context);
        } else {
          addRun(context.runs, getNodeValue(node), style);
        }
      }
    }
  }
}

function addLink(
  url: string,
  labelNodes: readonly Content[],
  style: RunStyle,
  context: InlineContext
): void {
  const label = flattenText(labelNodes).trim();
  const uri = toActionUri(url);
  const labelContext: InlineContext = { ...context, inLink: true };

  if (uri && claimLink(context.links, { label, uri, url })) {
    // A bare URL already shows on its button, which is the part that opens
    // it; writing it in the text as well shows the same address twice.
    if (label === "" || isBareUrl(label, url)) {
      return;
    }
    collectRuns(labelNodes, { ...style, href: uri }, labelContext);
    return;
  }

  // Not tappable here: keep the URL readable instead.
  if (label === "") {
    addRun(context.runs, url, style);
    return;
  }
  collectRuns(labelNodes, style, labelContext);
  if (!isBareUrl(label, url)) {
    addRun(context.runs, ` (${url})`, { ...style, muted: true });
  }
}

/** An image among other text reads as a link to it. */
function addImageLink(
  image: Image,
  style: RunStyle,
  context: InlineContext
): void {
  const alt = image.alt?.trim() ?? "";
  if (DATA_URI.test(image.url)) {
    addRun(context.runs, alt, style);
    return;
  }
  addLink(
    image.url,
    alt === "" ? [] : [{ type: "text", value: alt }],
    style,
    context
  );
}

/** Reserve a button for a link; false once the buttons are used up. */
function claimLink(links: LinkTarget[], target: LinkTarget): boolean {
  if (links.some((link) => link.uri === target.uri)) {
    return true;
  }
  if (links.length >= LINK_BUTTON_LIMIT) {
    return false;
  }
  links.push(target);
  return true;
}

function addRun(runs: Run[], text: string, style: RunStyle): void {
  if (text === "") {
    return;
  }
  const last = runs.at(-1);
  if (last && sameRunStyle(last, style)) {
    last.text += text;
    return;
  }
  runs.push({ ...style, text });
}

function sameRunStyle(a: RunStyle, b: RunStyle): boolean {
  return (
    a.bold === b.bold &&
    a.code === b.code &&
    a.href === b.href &&
    a.italic === b.italic &&
    a.muted === b.muted &&
    a.strike === b.strike
  );
}

function isPlainRun(run: Run): boolean {
  return (
    !(run.bold || run.code || run.italic || run.muted || run.strike) &&
    run.href === undefined
  );
}

function runsText(runs: readonly Run[]): string {
  let text = "";
  for (const run of runs) {
    text += run.text;
  }
  return text;
}

/**
 * One text component for a paragraph: plain text when nothing is styled,
 * otherwise spans. Every span repeats the size, weight, and color it needs —
 * whether spans inherit them from their text component is not specified.
 */
function runsComponent(
  runs: readonly Run[],
  style: BlockStyle
): LineFlexComponent | undefined {
  const text = runsText(runs);
  if (text.trim() === "") {
    return undefined;
  }
  if (runs.every(isPlainRun)) {
    return flexText(text, textStyle(style));
  }
  return flexRichText(
    runs.map((run) => flexSpan(run.text, spanStyle(run, style))),
    textStyle(style)
  );
}

function textStyle(style: BlockStyle): FlexTextStyle {
  return {
    color: style.color,
    size: style.size,
    weight: style.bold ? "bold" : undefined,
  };
}

function spanStyle(
  run: Run,
  style: BlockStyle
): Omit<FlexTextStyle, "align" | "flex" | "margin" | "wrap"> {
  let color = style.color;
  if (run.code) {
    color = COLOR_INLINE_CODE;
  } else if (run.href) {
    color = COLOR_LINK;
  } else if (run.muted) {
    color = COLOR_MUTED;
  }

  let decoration: FlexTextStyle["decoration"];
  if (run.strike) {
    decoration = "line-through";
  } else if (run.href) {
    decoration = "underline";
  }

  return {
    color,
    decoration,
    size: style.size,
    style: run.italic ? "italic" : undefined,
    weight: run.bold || style.bold ? "bold" : undefined,
  };
}

/** Link buttons, at most {@link LINK_BUTTON_LIMIT}, one per distinct URL. */
function linkButtons(links: readonly LinkTarget[]): LineFlexComponent[] {
  return links
    .slice(0, LINK_BUTTON_LIMIT)
    .map((link) => flexButton(uriAction(link.uri, buttonLabel(link)), "link"));
}

/** A button's label: required in Flex, at most 40 characters. */
function buttonLabel(link: LinkTarget): string {
  const label = link.label.replace(WHITESPACE_RUN, " ").trim();
  const text =
    label !== "" && !isBareUrl(label, link.url) ? label : displayUrl(link.url);
  return truncate(text, FLEX_ACTION_LABEL_LIMIT);
}

function uriAction(uri: string, label?: string): LineUriAction {
  return label === undefined
    ? { type: "uri", uri }
    : { label, type: "uri", uri };
}

/** Text of inline nodes with all formatting dropped; images give their alt. */
function flattenText(nodes: readonly Content[]): string {
  let text = "";
  for (const node of nodes) {
    if (node.type === "image" || node.type === "imageReference") {
      text += node.alt ?? "";
    } else if (node.type === "break") {
      text += "\n";
    } else {
      const children = getNodeChildren(node);
      text += children.length > 0 ? flattenText(children) : getNodeValue(node);
    }
  }
  return text;
}

// ---------------------------------------------------------------------------
// URLs
// ---------------------------------------------------------------------------

/**
 * A URL for reading: no scheme, no trailing slash, Thai left unescaped.
 * Takes the URL as written, so a Thai host reads as Thai, not punycode.
 */
function displayUrl(url: string): string {
  let readable = url.trim();
  try {
    readable = decodeURI(readable);
  } catch {
    // Keep the encoded form when it does not decode cleanly.
  }
  return (
    readable.replace(DISPLAY_SCHEME, "").replace(TRAILING_SLASHES, "") || url
  );
}

// ---------------------------------------------------------------------------
// Fitting blocks into bubbles
// ---------------------------------------------------------------------------

/**
 * Render a block as units that each fit a bubble, splitting it by structure
 * when it is too large. Anything that cannot be split falls back to
 * plain-text chunks.
 */
function toUnits(node: Content, context: RenderContext): Unit[] {
  const component = renderBlock(node, context);
  if (!component) {
    return [];
  }
  const bytes = flexByteSize(component);
  if (bytes <= UNIT_BUDGET) {
    return [{ bytes, component, node }];
  }
  const parts = splitBlock(node, bytes, context);
  if (!parts) {
    return plainTextUnits(node);
  }
  const units: Unit[] = [];
  for (const part of parts) {
    for (const unit of toUnits(part, context)) {
      units.push(unit);
    }
  }
  return units;
}

/**
 * Split an oversized block into smaller blocks of the same kind, or
 * undefined when it cannot be split.
 *
 * Every split yields at least two non-empty, disjoint pieces of the block —
 * fewer items, rows, or children, or shorter text — so each piece is
 * strictly smaller and recursion ends. A "split" into one piece would hand
 * back the same block forever (a code block whose language label alone fills
 * the bubble, say), so it counts as no split at all.
 */
function splitBlock(
  node: Content,
  bytes: number,
  context: RenderContext
): Content[] | undefined {
  const parts = splitByKind(node, bytes, context);
  return parts && parts.length >= 2 ? parts : undefined;
}

function splitByKind(
  node: Content,
  bytes: number,
  context: RenderContext
): Content[] | undefined {
  switch (node.type) {
    case "code":
      return splitText(node.value, chunkLimit(node.value.length, bytes)).map(
        (value) => ({ ...node, value })
      );
    case "paragraph":
    case "heading":
    case "html":
      return splitAsText(node, bytes);
    case "list":
      return splitList(node, context);
    case "blockquote":
    case "footnoteDefinition":
      return splitContainer(node, context);
    case "table":
      return splitTable(node);
    default:
      return undefined;
  }
}

/** Code units per chunk so a chunk renders at about the budget. */
function chunkLimit(length: number, bytes: number): number {
  const limit = Math.floor(length * (UNIT_BUDGET / bytes) * SPLIT_HEADROOM);
  // Shorter than the input whenever it can be; `splitText` needs at least 2.
  return Math.max(2, Math.min(length - 1, limit));
}

/**
 * Split a huge paragraph or heading as plain text. Inline styling is lost,
 * but only for a paragraph past 30 KB, where structure no longer helps.
 */
function splitAsText(node: Content, bytes: number): Content[] | undefined {
  const text = converter.fromAst(rootOf([node]));
  if (text.length < 2) {
    return undefined;
  }
  return splitText(text, chunkLimit(text.length, bytes)).map(
    (value): Content =>
      node.type === "heading"
        ? { ...node, children: [{ type: "text", value }] }
        : { children: [{ type: "text", value }], type: "paragraph" }
  );
}

/** Split a list into consecutive lists, numbering on where the last left off. */
function splitList(list: List, context: RenderContext): Content[] | undefined {
  const [first] = list.children;
  if (!first) {
    return undefined;
  }

  if (list.children.length === 1) {
    const pieces = splitListItem(first, itemContext(context));
    return pieces?.map((item) => ({ ...list, children: [item] }));
  }

  const sizes = list.children.map((item) =>
    measure(renderList({ ...list, children: [item] }, context))
  );
  const numbers = listNumbers(list);
  const lists: List[] = [];
  let offset = 0;
  for (const group of groupBySize(list.children, sizes)) {
    lists.push({
      ...list,
      children: group,
      start: list.ordered ? (numbers[offset] ?? list.start) : list.start,
    });
    offset += group.length;
  }
  return lists;
}

/** Split one list item; the pieces after the first continue it unmarked. */
function splitListItem(
  item: ListItem,
  context: RenderContext
): ListItem[] | undefined {
  const childGroups = splitChildren(item.children, context);
  if (!childGroups) {
    return undefined;
  }
  const continued = continuationItems.has(item);
  return childGroups.map((children, index) => {
    const piece: ListItem = {
      ...item,
      children: children as ListItem["children"],
    };
    if (continued || index > 0) {
      continuationItems.add(piece);
    }
    return piece;
  });
}

/** Split a quote or footnote into several, each holding some of its blocks. */
function splitContainer(
  node: Blockquote | FootnoteDefinition,
  context: RenderContext
): Content[] | undefined {
  const childContext =
    node.type === "footnoteDefinition" ? { ...context, style: NOTE } : context;
  return splitChildren(node.children, childContext)?.map(
    (children): Content => ({
      ...node,
      children: children as typeof node.children,
    })
  );
}

/**
 * Group a container's blocks so each group fits; a single block is split on
 * its own and each piece becomes a group.
 */
function splitChildren(
  children: readonly Content[],
  context: RenderContext
): Content[][] | undefined {
  const [only] = children;
  if (!only) {
    return undefined;
  }
  if (children.length === 1) {
    const bytes = measure(renderBlock(only, context));
    return splitBlock(only, bytes, context)?.map((piece) => [piece]);
  }
  const sizes = children.map((child) => measure(renderBlock(child, context)));
  return groupBySize(children, sizes);
}

/** Split a table by rows, repeating the header in every piece. */
function splitTable(table: MdastTable): Content[] | undefined {
  const [head, ...body] = table.children;
  if (!head || body.length === 0) {
    return undefined;
  }
  if (body.length === 1) {
    return tableAsParagraphs(table);
  }
  const headerBytes = measure(renderTable({ ...table, children: [head] }));
  const sizes = body.map(
    (row) =>
      measure(renderTable({ ...table, children: [head, row] })) - headerBytes
  );
  return groupBySize(body, sizes).map((rows) => ({
    ...table,
    children: [head, ...rows],
  }));
}

/** A one-row table too large for a bubble: one `Header: value` paragraph per cell. */
function tableAsParagraphs(table: MdastTable): Content[] {
  const [head, row] = table.children;
  const paragraphs: Content[] = [];
  for (const [index, cell] of (row?.children ?? []).entries()) {
    const header = head?.children[index];
    const label: PhrasingContent[] = header
      ? [
          {
            children: [...header.children, { type: "text", value: ":" }],
            type: "strong",
          },
          { type: "text", value: " " },
        ]
      : [];
    paragraphs.push({
      children: [...label, ...cell.children],
      type: "paragraph",
    });
  }
  return paragraphs;
}

/**
 * Greedily group items so each group's measured size stays within the
 * budget. Always returns at least two groups for two or more items, so a
 * split makes progress even when the estimate says everything fits.
 */
function groupBySize<T>(items: readonly T[], sizes: readonly number[]): T[][] {
  const budget = UNIT_BUDGET - CONTAINER_ALLOWANCE;
  const groups: T[][] = [];
  let group: T[] = [];
  let used = 0;
  for (const [index, item] of items.entries()) {
    const size = (sizes[index] ?? 0) + 1;
    if (group.length > 0 && used + size > budget) {
      groups.push(group);
      group = [];
      used = 0;
    }
    group.push(item);
    used += size;
  }
  if (group.length > 0) {
    groups.push(group);
  }
  if (groups.length === 1 && items.length > 1) {
    const half = Math.ceil(items.length / 2);
    return [items.slice(0, half), items.slice(half)];
  }
  return groups;
}

function measure(component: LineFlexComponent | undefined): number {
  return component ? flexByteSize(component) : 0;
}

/**
 * Last resort for a block that cannot be split by structure: its plain text
 * in chunks small enough to fit a bubble however the JSON escapes them.
 */
function plainTextUnits(node: Content): Unit[] {
  const units: Unit[] = [];
  const text = converter.fromAst(rootOf([node]));
  for (const chunk of splitText(text, PLAIN_CHUNK_LIMIT)) {
    const component = flexText(chunk, textStyle(BODY));
    units.push({
      bytes: flexByteSize(component),
      component,
      node: { children: [{ type: "text", value: chunk }], type: "paragraph" },
    });
  }
  return units;
}

/** JSON size of a bubble holding these units: the frame, commas, and units. */
function bubbleBytes(units: readonly Unit[]): number {
  let bytes = BUBBLE_BASE_BYTES + Math.max(0, units.length - 1);
  for (const unit of units) {
    bytes += unit.bytes;
  }
  return bytes;
}

const isSeparator = (unit: Unit): boolean =>
  unit.component.type === "separator";

const isHeading = (unit: Unit): boolean => unit.node.type === "heading";

/**
 * Pack units into bubbles in order. A heading that would end a bubble moves
 * to the next one with the block it introduces, and a rule never opens or
 * closes a bubble. Every unit fits an empty bubble on its own, so every
 * bubble stays within the limit.
 */
function packBubbles(units: readonly Unit[]): Unit[][] {
  const bubbles: Unit[][] = [];
  let current: Unit[] = [];
  /** JSON size of the bubble `current` would make, kept as units arrive. */
  let size = BUBBLE_BASE_BYTES;

  const sizeWith = (unit: Unit): number =>
    size + unit.bytes + (current.length > 0 ? 1 : 0);

  const add = (unit: Unit): void => {
    if (current.length === 0 && isSeparator(unit)) {
      return;
    }
    size = sizeWith(unit);
    current.push(unit);
  };

  const close = (): void => {
    while (current.length > 0 && isSeparator(current.at(-1) as Unit)) {
      current.pop();
    }
    if (current.length > 0) {
      bubbles.push(current);
    }
    current = [];
    size = BUBBLE_BASE_BYTES;
  };

  for (const unit of units) {
    if (sizeWith(unit) <= FLEX_BUBBLE_BYTES_LIMIT) {
      add(unit);
      continue;
    }

    let headings = 0;
    while (
      headings < current.length &&
      isHeading(current.at(-1 - headings) as Unit)
    ) {
      headings += 1;
    }
    const trailing = current.slice(current.length - headings);
    const carried =
      headings > 0 &&
      headings < current.length &&
      bubbleBytes([...trailing, unit]) <= FLEX_BUBBLE_BYTES_LIMIT
        ? trailing
        : [];

    current.length -= carried.length;
    close();
    for (const heading of carried) {
      add(heading);
    }
    add(unit);
  }
  close();
  return bubbles;
}

function altText(text: string, fallback: string): string {
  const chosen =
    [text, fallback].find((candidate) => candidate.trim() !== "") ??
    EMPTY_ALT_TEXT;
  return truncate(chosen, ALT_TEXT_LIMIT);
}

function rootOf(children: Content[]): Root {
  return { children, type: "root" };
}
