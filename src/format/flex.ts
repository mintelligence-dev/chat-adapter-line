/**
 * Flex Message building blocks shared by card and Markdown rendering.
 *
 * Limits come from the Messaging API reference (message objects and action
 * objects sections):
 * https://developers.line.biz/en/reference/messaging-api/#flex-message
 *
 * `limits.ts` re-exports the alt text and label limits defined here, next to
 * the other rules cards, rich answers, and native messages share. This module
 * imports nothing at runtime, so anything can build on it.
 */

import type {
  LineAction,
  LineFlexBox,
  LineFlexBubble,
  LineFlexComponent,
  LineFlexContainer,
} from "../types";

/**
 * Flex Message `altText` limit, which template and imagemap messages share
 * (`ALT_TEXT_LIMIT` in `limits.ts`).
 */
export const FLEX_ALT_TEXT_LIMIT = 1500;

/** Largest JSON a single bubble may serialize to, in bytes. */
export const FLEX_BUBBLE_BYTES_LIMIT = 30 * 1024;

/** Largest JSON a carousel may serialize to, in bytes. */
export const FLEX_CAROUSEL_BYTES_LIMIT = 50 * 1024;

/** Most bubbles a carousel holds. */
export const FLEX_CAROUSEL_BUBBLE_LIMIT = 12;

/**
 * Action labels inside Flex Messages may run to 40 characters; elsewhere
 * they stop at 20 (`ACTION_LABEL_LIMIT` in `limits.ts`).
 */
export const FLEX_ACTION_LABEL_LIMIT = 40;

/** Muted secondary text. */
export const COLOR_MUTED = "#8c8c8c";

/** Link text. */
export const COLOR_LINK = "#1a73e8";

/** Background behind code blocks. */
export const COLOR_CODE_BACKGROUND = "#f3f4f6";

/** Hairlines between table rows and sections. */
export const COLOR_SEPARATOR = "#e5e7eb";

/** Text style options common to text and span components. */
export interface FlexTextStyle {
  align?: "center" | "end" | "start";
  color?: string;
  decoration?: "line-through" | "none" | "underline";
  flex?: number;
  margin?: string;
  size?: string;
  style?: "italic" | "normal";
  weight?: "bold" | "regular";
  wrap?: boolean;
}

/** Copy only the defined style keys onto a component. */
function applyStyle(
  component: LineFlexComponent,
  style: FlexTextStyle
): LineFlexComponent {
  for (const [key, value] of Object.entries(style)) {
    if (value !== undefined) {
      component[key] = value;
    }
  }
  return component;
}

/** Splits text into user-perceived characters, when the runtime can. */
const graphemeSegmenter =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/**
 * Shorten text to `limit` UTF-16 code units, ending with `…`.
 *
 * Cuts only between grapheme clusters, so a Thai consonant keeps its vowel
 * and tone marks and an emoji sequence stays whole. Without
 * `Intl.Segmenter` it still never splits a surrogate pair. Cards and rich
 * answers clamp every label, display text, and alt text with it.
 */
export function truncate(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  if (limit <= 1) {
    return "…".slice(0, limit);
  }

  const budget = limit - 1;
  if (graphemeSegmenter) {
    let end = 0;
    for (const { index, segment } of graphemeSegmenter.segment(text)) {
      if (index + segment.length > budget) {
        break;
      }
      end = index + segment.length;
    }
    return `${text.slice(0, end)}…`;
  }

  let end = budget;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd8_00 && code <= 0xdb_ff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

/**
 * Flex text component. Wraps by default; LINE rejects empty text, so blank
 * input becomes a single space.
 */
export function flexText(
  text: string,
  style: FlexTextStyle = {}
): LineFlexComponent {
  return applyStyle(
    { text: text.length > 0 ? text : " ", type: "text", wrap: true },
    style
  );
}

/** Flex text component made of styled spans (bold, italic, strikethrough). */
export function flexRichText(
  spans: LineFlexComponent[],
  style: FlexTextStyle = {}
): LineFlexComponent {
  return applyStyle(
    { contents: spans, text: " ", type: "text", wrap: true },
    style
  );
}

/** Flex span: an inline run inside a rich text component. */
export function flexSpan(
  text: string,
  style: Omit<FlexTextStyle, "align" | "flex" | "margin" | "wrap"> = {}
): LineFlexComponent {
  return applyStyle({ text, type: "span" }, style);
}

/** Flex box. Extra properties (padding, background, …) pass through. */
export function flexBox(
  layout: LineFlexBox["layout"],
  contents: LineFlexComponent[],
  props: Record<string, unknown> = {}
): LineFlexBox {
  return { ...props, contents, layout, type: "box" };
}

/** Flex separator line. */
export function flexSeparator(margin = "md"): LineFlexComponent {
  return { color: COLOR_SEPARATOR, margin, type: "separator" };
}

/** Flex button wrapping an action. */
export function flexButton(
  action: LineAction,
  style: "link" | "primary" | "secondary" = "secondary",
  props: Record<string, unknown> = {}
): LineFlexComponent {
  return { ...props, action, height: "sm", style, type: "button" };
}

/** Flex image with full width and a cover crop by default. */
export function flexImage(
  url: string,
  props: Record<string, unknown> = {}
): LineFlexComponent {
  return {
    aspectMode: "cover",
    size: "full",
    type: "image",
    url,
    ...props,
  };
}

/** Assemble a bubble, leaving out empty sections. */
export function flexBubble(parts: {
  body: LineFlexComponent[];
  footer?: LineFlexComponent[];
  header?: LineFlexComponent[];
  hero?: LineFlexComponent;
  size?: LineFlexBubble["size"];
}): LineFlexBubble {
  const bubble: LineFlexBubble = {
    body: flexBox(
      "vertical",
      parts.body.length > 0 ? parts.body : [flexText(" ")],
      {
        spacing: "md",
      }
    ),
    type: "bubble",
  };
  if (parts.size) {
    bubble.size = parts.size;
  }
  if (parts.header && parts.header.length > 0) {
    bubble.header = flexBox("vertical", parts.header, { spacing: "sm" });
  }
  if (parts.hero) {
    bubble.hero = parts.hero;
  }
  if (parts.footer && parts.footer.length > 0) {
    bubble.footer = flexBox("vertical", parts.footer, { spacing: "sm" });
  }
  return bubble;
}

/** UTF-8 size of a value's JSON, the measure LINE's size limits use. */
export function flexByteSize(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** True when a container fits LINE's JSON size and bubble-count limits. */
export function fitsFlexLimits(container: LineFlexContainer): boolean {
  if (container.type === "bubble") {
    return flexByteSize(container) <= FLEX_BUBBLE_BYTES_LIMIT;
  }
  return (
    container.contents.length <= FLEX_CAROUSEL_BUBBLE_LIMIT &&
    flexByteSize(container) <= FLEX_CAROUSEL_BYTES_LIMIT &&
    container.contents.every(
      (bubble) => flexByteSize(bubble) <= FLEX_BUBBLE_BYTES_LIMIT
    )
  );
}

/** Columns above this render each row as a stacked `header: value` block. */
export const TABLE_GRID_COLUMN_LIMIT = 4;

/**
 * Render a table as Flex components.
 *
 * Narrow tables become a real grid — one horizontal box per row, bold header,
 * hairlines between rows. Wide tables cannot fit a phone-width bubble as a
 * grid, so each row becomes a stacked block of `header: value` lines.
 */
export function flexTable(
  headers: string[],
  rows: string[][],
  options: { caption?: string } = {}
): LineFlexComponent[] {
  const out: LineFlexComponent[] = [];
  if (options.caption) {
    out.push(flexText(options.caption, { size: "sm", weight: "bold" }));
  }

  const columns = Math.max(headers.length, ...rows.map((row) => row.length));
  if (columns === 0) {
    return out;
  }

  if (columns <= TABLE_GRID_COLUMN_LIMIT) {
    const cellRow = (cells: string[], bold: boolean): LineFlexBox =>
      flexBox(
        "horizontal",
        Array.from({ length: columns }, (_, index) =>
          flexText(cells[index] ?? "", {
            flex: 1,
            size: "xs",
            weight: bold ? "bold" : undefined,
          })
        ),
        { spacing: "sm" }
      );

    const grid: LineFlexComponent[] = [];
    if (headers.length > 0) {
      grid.push(cellRow(headers, true));
    }
    for (const row of rows) {
      if (grid.length > 0) {
        grid.push(flexSeparator("sm"));
      }
      grid.push(cellRow(row, false));
    }
    out.push(flexBox("vertical", grid, { spacing: "sm" }));
    return out;
  }

  rows.forEach((row, rowIndex) => {
    if (rowIndex > 0) {
      out.push(flexSeparator("sm"));
    }
    out.push(
      flexBox(
        "vertical",
        row.map((cell, index) =>
          flexRichText(
            [
              flexSpan(`${headers[index] ?? `#${index + 1}`}: `, {
                color: COLOR_MUTED,
              }),
              flexSpan(cell.length > 0 ? cell : " "),
            ],
            { size: "xs" }
          )
        ),
        { spacing: "xs" }
      )
    );
  });
  return out;
}
