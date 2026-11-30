/**
 * Splitting long text into LINE text messages.
 *
 * A text message holds at most 5,000 characters, counted in UTF-16 code
 * units. Longer text is split where a reader would pause — a paragraph, a
 * line, a sentence, a word — and never inside a grapheme cluster, so emoji,
 * flags, and Thai consonants with their vowel and tone marks stay whole.
 *
 * Thai, like several other scripts, is written without spaces between words.
 * Word boundaries come from `Intl.Segmenter`, whose dictionary-based
 * segmentation finds them (Node.js 20+ ships the full ICU data it needs).
 * Where `Intl.Segmenter` is missing, splitting falls back to spaces and to
 * code-point-safe cuts.
 *
 * @see https://developers.line.biz/en/reference/messaging-api/#text-message
 */

import { ValidationError } from "@chat-adapter/shared";

/** Most characters (UTF-16 code units) one LINE text message may hold. */
export const LINE_TEXT_LIMIT = 5000;

/**
 * Code units past the limit handed to a segmenter as context. Boundaries
 * depend on what follows them, so the window reaches past the limit and only
 * boundaries comfortably inside it are trusted.
 */
const LOOKAHEAD = 128;

/** Blank lines between paragraphs; a line holding only spaces counts as blank. */
const PARAGRAPH_BREAK = /\r?\n(?:[ \t]*\r?\n)+/g;
const PARAGRAPH_BREAK_AT = /\r?\n(?:[ \t]*\r?\n)+/y;

/** One line break; `\r\n` is never pulled apart. */
const LINE_BREAK = /\r?\n/g;
const LINE_BREAK_AT = /\r?\n/y;

/**
 * Whitespace text may wrap at. No-break spaces (U+00A0, U+2007, U+202F) are
 * left out on purpose: they exist to keep their neighbours together. U+200B
 * is in: Thai text uses it to mark word boundaries invisibly.
 */
const SPACE = /[\t\v\f   -  -​ 　]+/g;
const SPACE_AT = /[\t\v\f   -  -​ 　]+/y;
const ONLY_SPACE = /^[\t\v\f   -  -​ 　]+$/;
const TRAILING_SPACE = /[\t\v\f   -  -​ 　]+$/;

type Granularity = "grapheme" | "sentence" | "word";

/** Segmenters are costly to build, so each granularity is built once. */
const segmenters = new Map<Granularity, Intl.Segmenter | null>();

/**
 * A segmenter for Thai rules, or null where the runtime has no
 * `Intl.Segmenter`. The `th` locale enables Thai dictionary word breaking
 * and does not change how other scripts segment.
 */
function getSegmenter(granularity: Granularity): Intl.Segmenter | null {
  let segmenter = segmenters.get(granularity);
  if (segmenter === undefined) {
    segmenter =
      typeof Intl === "object" && typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter("th", { granularity })
        : null;
    segmenters.set(granularity, segmenter);
  }
  return segmenter;
}

/** Finds the end of a part inside a window, or undefined when it has none. */
type BreakFinder = (window: string, limit: number) => number | undefined;

/** A kind of break point, best first, with the separator it drops. */
interface BreakRule {
  find: BreakFinder;
  /** Sticky pattern for the separator after the break; empty when unmatched. */
  separator: RegExp;
}

/**
 * Split text into parts of at most `limit` UTF-16 code units — the unit
 * LINE counts text length in.
 *
 * A part ends at the best break point found in the back half of its window,
 * so parts stay reasonably full: a paragraph break, then a line break, then
 * the end of a sentence, then a word boundary (Thai included), then any
 * space. Without one the cut is hard, but it still falls between grapheme
 * clusters. The separator at a break is dropped; nothing else is lost or
 * repeated. Parts holding only whitespace are left out.
 *
 * @param text - Text to split
 * @param limit - Largest part, in UTF-16 code units. Defaults to {@link LINE_TEXT_LIMIT}.
 * @throws ValidationError when `limit` is not an integer of at least 2 — a
 *   single astral character needs two code units
 *
 * @example
 * ```typescript
 * splitText(answer).map((text) => ({ text, type: "text" }));
 * ```
 */
export function splitText(
  text: string,
  limit: number = LINE_TEXT_LIMIT
): string[] {
  if (!Number.isInteger(limit) || limit < 2) {
    throw new ValidationError(
      "line",
      `splitText limit must be an integer of at least 2, got ${limit}`
    );
  }

  const parts: string[] = [];
  let start = 0;
  while (text.length - start > limit) {
    const window = text.slice(start, start + limit + LOOKAHEAD);
    const { end, separator } = findBreak(window, limit);
    parts.push(text.slice(start, start + end));
    // Measure the separator on the full text: a run of blank lines may
    // reach past the window.
    start += end + matchLengthAt(separator, text, start + end);
  }
  parts.push(text.slice(start));

  return parts.filter((part) => part.trim() !== "");
}

/** True when a break at `end` keeps the part in the back half of the window. */
const inBackHalf = (end: number, limit: number): boolean =>
  end >= limit / 2 && end <= limit;

/** Never matches, for hard cuts that drop nothing. */
const NO_SEPARATOR = /(?!)/y;

/** Break points, best first. */
const BREAK_RULES: readonly BreakRule[] = [
  { find: lastMatchStart(PARAGRAPH_BREAK), separator: PARAGRAPH_BREAK_AT },
  { find: lastMatchStart(LINE_BREAK), separator: LINE_BREAK_AT },
  { find: lastSentenceEnd, separator: SPACE_AT },
  { find: lastWordBoundary, separator: SPACE_AT },
  // Mostly for runtimes without Intl.Segmenter; with it, the word rule has
  // already considered every space.
  { find: lastMatchStart(SPACE), separator: SPACE_AT },
];

/** The best break for the first part of `window`. */
function findBreak(
  window: string,
  limit: number
): { end: number; separator: RegExp } {
  for (const rule of BREAK_RULES) {
    const end = rule.find(window, limit);
    if (end !== undefined) {
      return { end, separator: rule.separator };
    }
  }
  return { end: hardCut(window, limit), separator: NO_SEPARATOR };
}

/** Finder for the last match of a global pattern that starts in the back half. */
function lastMatchStart(pattern: RegExp): BreakFinder {
  return (window, limit) => {
    let found: number | undefined;
    for (const match of window.matchAll(pattern)) {
      const index = match.index ?? 0;
      if (index > limit) {
        break;
      }
      if (inBackHalf(index, limit)) {
        found = index;
      }
    }
    return found;
  };
}

/**
 * The last sentence end in the back half, before the spaces that follow it.
 * Sentence segmentation knows `.`, `!`, `?`, and their counterparts in other
 * scripts, such as the ideographic full stop.
 */
function lastSentenceEnd(window: string, limit: number): number | undefined {
  const segmenter = getSegmenter("sentence");
  if (!segmenter) {
    return undefined;
  }
  let found: number | undefined;
  for (const { index, segment } of segmenter.segment(window)) {
    // The window's last sentence may be cut short, so its end proves nothing.
    if (index + segment.length >= window.length) {
      break;
    }
    const end = index + segment.replace(TRAILING_SPACE, "").length;
    if (end > limit) {
      break;
    }
    if (inBackHalf(end, limit)) {
      found = end;
    }
  }
  return found;
}

/**
 * The last word boundary in the back half: before a run of spaces, or between
 * two words written together — the norm in Thai.
 *
 * Boundaries next to punctuation are skipped, so a part never ends right
 * before a comma or inside a URL's punctuation.
 */
function lastWordBoundary(window: string, limit: number): number | undefined {
  const segmenter = getSegmenter("word");
  if (!segmenter) {
    return undefined;
  }
  let found: number | undefined;
  let previousIsWord = false;
  for (const { index, isWordLike, segment } of segmenter.segment(window)) {
    if (index > limit) {
      break;
    }
    const isWord = isWordLike === true;
    const breaksHere =
      index > 0 && (ONLY_SPACE.test(segment) || (isWord && previousIsWord));
    if (breaksHere && inBackHalf(index, limit)) {
      found = index;
    }
    previousIsWord = isWord;
  }
  return found;
}

/**
 * Cut at the last grapheme cluster boundary that fits.
 *
 * A single cluster longer than the limit (pathological combining-mark runs)
 * cannot fit anywhere, so it is cut between code points instead — still never
 * between the halves of a surrogate pair or between `\r` and `\n`.
 */
function hardCut(window: string, limit: number): number {
  const segmenter = getSegmenter("grapheme");
  if (segmenter) {
    let end = 0;
    for (const { index, segment } of segmenter.segment(window)) {
      if (index + segment.length > limit) {
        break;
      }
      end = index + segment.length;
    }
    if (end > 0) {
      return end;
    }
  }

  let end = limit;
  const before = window.charCodeAt(end - 1);
  const isHighSurrogate = before >= 0xd8_00 && before <= 0xdb_ff;
  const splitsCrLf = window[end - 1] === "\r" && window[end] === "\n";
  if (isHighSurrogate || splitsCrLf) {
    end -= 1;
  }
  return end;
}

/** Length of a sticky pattern's match at `index`, or 0. */
function matchLengthAt(pattern: RegExp, text: string, index: number): number {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0].length ?? 0;
}
