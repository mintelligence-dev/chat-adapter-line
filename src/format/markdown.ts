/**
 * LINE format conversion.
 *
 * LINE text messages render no Markdown at all — no bold, italics, links, or
 * code spans — so outbound Markdown is flattened, straight from its AST, to
 * the plain text a reader would expect:
 *
 * - emphasis, strong, and strikethrough markers are dropped
 * - inline code and code blocks are kept verbatim
 * - links read `label (url)`; bare and autolinked URLs appear once
 * - lists use `•` / `1.` markers, nested lists are indented
 * - tables become `Header: value` blocks, one per row, because padded
 *   columns cannot line up in LINE's proportional font
 *
 * Inbound text is taken literally. LINE users type plain text, so `1. foo`
 * or a lone `*` must survive unchanged rather than turn into a list or
 * emphasis.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#text-message
 */

import {
  type AdapterPostableMessage,
  BaseFormatConverter,
  type CardChild,
  type CardElement,
  type Content,
  convertEmojiPlaceholders,
  getNodeChildren,
  getNodeValue,
  type List,
  type ListItem,
  type MdastTable,
  type Nodes,
  type Paragraph,
  type Root,
} from "chat";

/** A link reference definition, `[id]: https://…`. */
export type MarkdownDefinition = Extract<Nodes, { type: "definition" }>;

/** Inline content of a paragraph, heading, or table cell. */
type PhrasingContent = Paragraph["children"][number];

/** State threaded through one plain-text render. */
interface RenderContext {
  /** Link reference definitions by identifier. */
  definitions: ReadonlyMap<string, MarkdownDefinition>;
  /** Inside a link label an image collapses to its alt text. */
  inLink: boolean;
}

/** Blocks are separated by one blank line. */
const BLOCK_SEPARATOR = "\n\n";

/** Unordered list bullets by nesting depth, cycling past the last. */
const BULLETS = ["•", "◦", "▪"] as const;

/** Indent for nested lists and for the wrapped lines of a list item. */
const LIST_INDENT = "   ";

/** Starts every line of a blockquote so it still reads as a quote. */
const QUOTE_MARKER = ">";

/** GFM task list checkboxes. */
const TASK_DONE = "☑";
const TASK_OPEN = "☐";

/** Plain-text stand-in for a thematic break (`---`). */
export const THEMATIC_BREAK_TEXT = "———";

/**
 * A blank line between two non-empty lines — where literal text starts a new
 * paragraph. Longer runs of newlines stay inside one paragraph as `break`
 * nodes, so the exact count survives a round trip.
 */
const PARAGRAPH_GAP = /(?<=[^\n])\n\n(?=[^\n])/;

/** Schemes an autolink puts in front of the text it was written as. */
const LINK_SCHEME = /^(?:https?:\/\/|mailto:|tel:)/i;

const TRAILING_SLASHES = /\/+$/;

/** `<br>` in raw HTML: the usual way to break a line inside a table cell. */
const HTML_LINE_BREAK = /<br\s*\/?>/gi;

/**
 * Replace Chat SDK emoji placeholders (`{{emoji:thumbs_up}}`) with Unicode.
 *
 * LINE renders Unicode emoji. The SDK has no `line` platform key, so this
 * asks for its Unicode mapping — the one Google Chat uses — which also covers
 * custom emoji registered with `createEmoji`.
 */
export function convertLineEmoji(text: string): string {
  return convertEmojiPlaceholders(text, "gchat");
}

/**
 * True when a link's label is just its URL, as written or as autolinked.
 *
 * GFM autolinks `www.example.com` to `http://www.example.com` and
 * `me@example.com` to `mailto:me@example.com`; those read once, not twice.
 */
export function isBareUrl(label: string, url: string): boolean {
  return comparableUrl(label) === comparableUrl(url);
}

function comparableUrl(value: string): string {
  return value
    .trim()
    .replace(LINK_SCHEME, "")
    .replace(TRAILING_SLASHES, "")
    .toLowerCase();
}

/**
 * Collect link reference definitions so `[label][id]` links can be resolved.
 * The first definition of an identifier wins, as in CommonMark.
 */
export function collectDefinitions(ast: Root): Map<string, MarkdownDefinition> {
  const definitions = new Map<string, MarkdownDefinition>();
  const visit = (nodes: Content[]): void => {
    for (const node of nodes) {
      if (node.type === "definition" && !definitions.has(node.identifier)) {
        definitions.set(node.identifier, node);
      }
      visit(getNodeChildren(node));
    }
  };
  visit(ast.children);
  return definitions;
}

/**
 * Converts between mdast and the plain text of a LINE text message.
 */
export class LineFormatConverter extends BaseFormatConverter {
  /**
   * Render an AST as the plain text LINE displays.
   *
   * Never trims, and drops only blocks that render to nothing, so the literal
   * AST built by {@link LineFormatConverter.toAst} renders back to exactly
   * the text it came from. Emoji placeholders are left alone here — they are
   * converted for outbound posts by {@link LineFormatConverter.renderPostable}.
   */
  fromAst(ast: Root): string {
    return blocksToText(
      ast.children,
      { definitions: collectDefinitions(ast), inLink: false },
      BLOCK_SEPARATOR
    );
  }

  /**
   * Build a literal AST for inbound LINE text.
   *
   * Nothing is parsed as Markdown. A blank line between two lines of text
   * starts a new paragraph and every other newline becomes a `break` node, so
   * handlers still see the text's shape and `fromAst(toAst(text)) === text`.
   */
  toAst(platformText: string): Root {
    return {
      children:
        platformText === ""
          ? []
          : platformText.split(PARAGRAPH_GAP).map(literalParagraph),
      type: "root",
    };
  }

  /**
   * Render any postable as LINE text.
   *
   * Dispatches exactly like the base class — strings and `raw` pass through,
   * `markdown` and `ast` are flattened, cards fall back to their text — and
   * then turns emoji placeholders into Unicode, which LINE displays natively.
   */
  override renderPostable(message: AdapterPostableMessage): string {
    return convertLineEmoji(super.renderPostable(message));
  }

  /**
   * Plain-text fallback for a card.
   *
   * The base class marks the title with `**`, which LINE would show
   * literally, so every part is plain text here.
   */
  protected override cardToFallbackText(card: CardElement): string {
    const parts: string[] = [];
    if (card.title) {
      parts.push(card.title);
    }
    if (card.subtitle) {
      parts.push(card.subtitle);
    }
    for (const child of card.children) {
      const text = this.cardChildToFallbackText(child);
      if (text) {
        parts.push(text);
      }
    }
    return parts.join("\n");
  }

  /** Plain-text fallback for one card element; `null` when it has none. */
  protected override cardChildToFallbackText(child: CardChild): string | null {
    switch (child.type) {
      case "text":
        // Card text is Markdown on platforms that render it.
        return this.fromMarkdown(child.content);
      case "fields":
        return child.children
          .map((field) => labeledValue(field.label, field.value))
          .join("\n");
      case "link":
        return linkText(child.label, child.url);
      case "image":
        return child.alt || null;
      case "divider":
        return THEMATIC_BREAK_TEXT;
      case "table":
        return rowsToText(child.headers, child.rows);
      case "section": {
        const texts: string[] = [];
        for (const nested of child.children) {
          const text = this.cardChildToFallbackText(nested);
          if (text) {
            texts.push(text);
          }
        }
        return texts.length > 0 ? texts.join("\n") : null;
      }
      case "actions":
        return null;
      default:
        return super.cardChildToFallbackText(child);
    }
  }
}

/** Shared converter for the module-level helpers. */
const converter = new LineFormatConverter();

/**
 * Render Markdown as the plain text of a LINE text message, with emoji
 * placeholders turned into Unicode.
 *
 * @example
 * ```typescript
 * markdownToLineText("**Total**: [receipt](https://example.com/r/1)");
 * // "Total: receipt (https://example.com/r/1)"
 * ```
 */
export function markdownToLineText(markdown: string): string {
  return converter.renderPostable({ markdown });
}

/**
 * Text for raw HTML: `<br>` becomes a newline — the usual way to break a line
 * inside a table cell — and any other markup is kept as written.
 */
export function htmlToPlainText(html: string): string {
  return html.replace(HTML_LINE_BREAK, "\n");
}

/** Nodes with no text of their own. */
export const isEmptyNode = (node: Content): boolean =>
  node.type === "thematicBreak" || node.type === "html";

// ---------------------------------------------------------------------------
// Literal AST (inbound)
// ---------------------------------------------------------------------------

/** One paragraph of literal text: text runs with a `break` per newline. */
function literalParagraph(text: string): Paragraph {
  const children: PhrasingContent[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (index > 0) {
      children.push({ type: "break" });
    }
    if (line !== "") {
      children.push({ type: "text", value: line });
    }
  }
  return { children, type: "paragraph" };
}

// ---------------------------------------------------------------------------
// Plain-text rendering (outbound)
// ---------------------------------------------------------------------------

/** Render blocks, skipping ones that render to nothing. */
function blocksToText(
  nodes: readonly Content[],
  context: RenderContext,
  separator: string
): string {
  const blocks: string[] = [];
  for (const node of nodes) {
    const text = nodeToText(node, context);
    // Whitespace-only blocks are kept: literal text must round-trip.
    if (text !== "") {
      blocks.push(text);
    }
  }
  return blocks.join(separator);
}

/** Render inline content. */
function inlineToText(
  nodes: readonly Content[],
  context: RenderContext
): string {
  let text = "";
  for (const node of nodes) {
    text += nodeToText(node, context);
  }
  return text;
}

function nodeToText(node: Content, context: RenderContext): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
    case "code":
      return node.value;
    case "paragraph":
    case "heading":
    case "emphasis":
    case "strong":
    case "delete":
    case "tableCell":
      return inlineToText(node.children, context);
    case "break":
      return "\n";
    case "html":
      return htmlToPlainText(node.value);
    case "thematicBreak":
      return THEMATIC_BREAK_TEXT;
    case "link":
      return linkText(
        inlineToText(node.children, { ...context, inLink: true }),
        node.url
      );
    case "linkReference": {
      const label = inlineToText(node.children, { ...context, inLink: true });
      const definition = context.definitions.get(node.identifier);
      return definition ? linkText(label, definition.url) : label;
    }
    case "image":
      return imageText(node.alt, node.url, context);
    case "imageReference": {
      const definition = context.definitions.get(node.identifier);
      return definition
        ? imageText(node.alt, definition.url, context)
        : (node.alt ?? "");
    }
    case "definition":
    case "yaml":
      // Definitions are resolved into their references; front matter is
      // metadata, not message text.
      return "";
    case "footnoteReference":
      return `[${node.label ?? node.identifier}]`;
    case "footnoteDefinition":
      return hangingIndent(
        `[${node.label ?? node.identifier}]`,
        blocksToText(node.children, context, "\n")
      );
    case "blockquote":
      return quoteText(blocksToText(node.children, context, BLOCK_SEPARATOR));
    case "list":
      return listToText(node, context, 0);
    case "listItem":
      return blocksToText(node.children, context, "\n");
    case "table":
      return tableToText(node, context);
    case "tableRow":
      return node.children
        .map((cell) => inlineToText(cell.children, context))
        .join(" | ");
    default:
      return unknownNodeText(node, context);
  }
}

/** Nodes from Markdown extensions this converter does not know. */
function unknownNodeText(node: Content, context: RenderContext): string {
  const children = getNodeChildren(node);
  return children.length > 0
    ? inlineToText(children, context)
    : getNodeValue(node);
}

/** `label (url)`, or the URL alone when the label adds nothing. */
function linkText(label: string, url: string): string {
  if (label.trim() === "") {
    return url;
  }
  return isBareUrl(label, url) ? label : `${label} (${url})`;
}

function imageText(
  alt: string | null | undefined,
  url: string,
  context: RenderContext
): string {
  // Inside a link the link's own URL follows, so the image adds only alt.
  if (context.inLink) {
    return alt ?? "";
  }
  return alt ? `${alt} (${url})` : url;
}

/** Put `marker` before the first line and indent the rest under it. */
function hangingIndent(marker: string, body: string): string {
  if (body === "") {
    return marker;
  }
  return body
    .split("\n")
    .map((line, index) => {
      if (index === 0) {
        return `${marker} ${line}`;
      }
      return line === "" ? line : `${LIST_INDENT}${line}`;
    })
    .join("\n");
}

/** Prefix every line so the block still reads as a quote. */
function quoteText(body: string): string {
  if (body === "") {
    return "";
  }
  return body
    .split("\n")
    .map((line) => (line === "" ? QUOTE_MARKER : `${QUOTE_MARKER} ${line}`))
    .join("\n");
}

/**
 * Render a list. Nested lists render inside their item and are indented with
 * the item's wrapped lines, so each level sits one indent further in.
 */
function listToText(list: List, context: RenderContext, depth: number): string {
  const items: string[] = [];
  let number = list.start ?? 1;
  for (const item of list.children) {
    items.push(
      hangingIndent(
        listItemMarker(list, item, number, depth),
        listItemToText(item, context, depth)
      )
    );
    number += 1;
  }
  return items.join("\n");
}

function listItemToText(
  item: ListItem,
  context: RenderContext,
  depth: number
): string {
  const blocks: string[] = [];
  for (const child of item.children) {
    const text =
      child.type === "list"
        ? listToText(child, context, depth + 1)
        : nodeToText(child, context);
    if (text !== "") {
      blocks.push(text);
    }
  }
  return blocks.join("\n");
}

/**
 * Marker for a list item: a bullet by nesting depth (`•`, `◦`, `▪`), `1.`
 * for ordered lists, and a checkbox for GFM task items. Shared by the text
 * and Flex renderers so both read the same.
 */
export function listItemMarker(
  list: List,
  item: ListItem,
  number: number,
  depth: number
): string {
  let task = "";
  if (typeof item.checked === "boolean") {
    task = item.checked ? TASK_DONE : TASK_OPEN;
  }
  if (list.ordered) {
    return task ? `${number}. ${task}` : `${number}.`;
  }
  return task || (BULLETS[depth % BULLETS.length] ?? BULLETS[0]);
}

function tableToText(table: MdastTable, context: RenderContext): string {
  const [head, ...body] = table.children;
  const cellsOf = (row: (typeof table.children)[number]): string[] =>
    row.children.map((cell) => inlineToText(cell.children, context));
  return rowsToText(head ? cellsOf(head) : [], body.map(cellsOf));
}

/**
 * Render table rows as blocks of `Header: value` lines.
 *
 * LINE's proportional font cannot line up padded columns, so an ASCII grid
 * turns into a jumble. Labeled lines read the same on every device.
 */
function rowsToText(
  headers: readonly string[],
  rows: readonly string[][]
): string {
  if (rows.length === 0) {
    return headers.filter((header) => header.trim() !== "").join(" | ");
  }
  const blocks: string[] = [];
  for (const row of rows) {
    const lines = row
      .map((cell, index) => labeledValue(headers[index], cell))
      .filter((line) => line !== "");
    if (lines.length > 0) {
      blocks.push(lines.join("\n"));
    }
  }
  return blocks.join(BLOCK_SEPARATOR);
}

/** `Label: value`, or the value alone when there is no label. */
function labeledValue(label: string | undefined, value: string): string {
  const name = label?.trim() ?? "";
  const text = value.trim();
  if (name === "") {
    return text;
  }
  return text === "" ? `${name}:` : `${name}: ${text}`;
}
