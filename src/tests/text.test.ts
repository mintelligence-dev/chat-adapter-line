import { ValidationError } from "@chat-adapter/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LINE_TEXT_LIMIT, splitText } from "../format/text";

const graphemes = new Intl.Segmenter("th", { granularity: "grapheme" });
const words = new Intl.Segmenter("th", { granularity: "word" });

/** Empty, or nothing but whitespace: what a split may drop between parts. */
const WHITESPACE_ONLY_PATTERN = /^\s*$/;

/** Offsets where a grapheme cluster starts or ends. */
function graphemeBoundaries(text: string): Set<number> {
  const offsets = new Set<number>([text.length]);
  for (const { index } of graphemes.segment(text)) {
    offsets.add(index);
  }
  return offsets;
}

/** Offsets of every word boundary in the full text. */
function wordBoundaries(text: string): Set<number> {
  const offsets = new Set<number>([text.length]);
  for (const { index } of words.segment(text)) {
    offsets.add(index);
  }
  return offsets;
}

/**
 * Walk the original text and locate every part in order. Whatever lies
 * between two parts must be a dropped separator (whitespace only), so no
 * content is lost or repeated. Returns each part's [start, end) offsets, or
 * the first place the walk breaks.
 */
function locateParts(
  text: string,
  parts: string[]
): { spans: [number, number][] } | { error: string } {
  const spans: [number, number][] = [];
  let position = 0;
  for (const [index, part] of parts.entries()) {
    const start = text.indexOf(part, position);
    if (start < position) {
      return { error: `part ${index} is missing after offset ${position}` };
    }
    if (!WHITESPACE_ONLY_PATTERN.test(text.slice(position, start))) {
      return { error: `text was lost between offsets ${position}-${start}` };
    }
    spans.push([start, start + part.length]);
    position = start + part.length;
  }
  if (!WHITESPACE_ONLY_PATTERN.test(text.slice(position))) {
    return { error: `text was lost after offset ${position}` };
  }
  return { spans };
}

/**
 * Every shared invariant the parts break: size, losslessness, and
 * grapheme-safe cuts. A valid split has none.
 */
function splitViolations(
  text: string,
  parts: string[],
  limit: number
): string[] {
  const violations: string[] = [];
  for (const [index, part] of parts.entries()) {
    if (part.length > limit) {
      violations.push(`part ${index} is ${part.length} long, over ${limit}`);
    }
    if (part.trim() === "") {
      violations.push(`part ${index} is blank`);
    }
  }
  const located = locateParts(text, parts);
  if ("error" in located) {
    return [...violations, located.error];
  }
  const boundaries = graphemeBoundaries(text);
  for (const [start, end] of located.spans) {
    for (const offset of [start, end]) {
      if (!boundaries.has(offset)) {
        violations.push(`offset ${offset} cuts a grapheme cluster`);
      }
    }
  }
  return violations;
}

const THAI_SENTENCES = [
  "ภาษาไทยเป็นภาษาที่ไม่มีการเว้นวรรคระหว่างคำทำให้การตัดคำต้องอาศัยพจนานุกรม",
  "ระบบตอบกลับอัตโนมัติควรแบ่งข้อความยาวออกเป็นหลายส่วนโดยไม่ตัดกลางคำ",
  "ผู้ใช้งานไลน์ในประเทศไทยมีจำนวนมากและนิยมส่งข้อความหาร้านค้าผ่านบัญชีทางการ",
  "วันนี้อากาศดีมากเราจะไปเที่ยวทะเลกันที่จังหวัดชลบุรีกับครอบครัวช่วงสุดสัปดาห์",
  "การประมวลผลภาษาธรรมชาติช่วยให้คอมพิวเตอร์เข้าใจข้อความที่มนุษย์เขียน",
];

/** A long Thai paragraph with no spaces at all. */
function thaiParagraph(length: number): string {
  let text = "";
  let index = 0;
  while (text.length < length) {
    text += THAI_SENTENCES[index % THAI_SENTENCES.length];
    index += 1;
  }
  return text;
}

beforeEach(() => {
  // Nothing here talks to LINE; fail loudly if anything ever tries.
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

describe("LINE_TEXT_LIMIT", () => {
  it("is LINE's 5000-character text message limit", () => {
    expect(LINE_TEXT_LIMIT).toBe(5000);
  });
});

describe("splitText", () => {
  describe("short text", () => {
    it("returns text within the limit as a single part", () => {
      expect(splitText("hello")).toEqual(["hello"]);
    });

    it("keeps text of exactly the limit whole", () => {
      const text = "x".repeat(LINE_TEXT_LIMIT);
      expect(splitText(text)).toEqual([text]);
    });

    it("keeps leading and trailing whitespace of a single part", () => {
      expect(splitText("  indented\n")).toEqual(["  indented\n"]);
    });

    it("returns nothing for empty or whitespace-only text", () => {
      expect(splitText("")).toEqual([]);
      expect(splitText(" \n\t \n")).toEqual([]);
    });
  });

  describe("limits", () => {
    it("defaults to LINE_TEXT_LIMIT", () => {
      const parts = splitText("x".repeat(12_000));
      expect(parts.map((part) => part.length)).toEqual([5000, 5000, 2000]);
    });

    it("hard-cuts one past the limit at the limit", () => {
      const text = "y".repeat(LINE_TEXT_LIMIT + 1);
      expect(splitText(text)).toEqual(["y".repeat(5000), "y"]);
    });

    it.each([0, 1, 1.5, -5, Number.NaN])("rejects a limit of %s", (limit) => {
      expect(() => splitText("abc", limit)).toThrow(ValidationError);
    });
  });

  describe("break preference", () => {
    it("prefers a paragraph break over a line break and spaces", () => {
      const first = `${"a".repeat(30)}\n\n${"b".repeat(20)}`;
      const text = `${first}\n${"c ".repeat(30)}`;
      const parts = splitText(text, 60);
      expect(parts[0]).toBe("a".repeat(30));
      expect(splitViolations(text, parts, 60)).toEqual([]);
    });

    it("drops a whole run of blank lines, even past the window", () => {
      const text = `${"a".repeat(40)}${"\n".repeat(400)}${"b".repeat(40)}`;
      const parts = splitText(text, 50);
      expect(parts).toEqual(["a".repeat(40), "b".repeat(40)]);
    });

    it("treats lines holding only spaces as blank", () => {
      const text = `${"a".repeat(40)}\n   \n${"b".repeat(40)}`;
      expect(splitText(text, 60)).toEqual(["a".repeat(40), "b".repeat(40)]);
    });

    it("prefers a line break over a later sentence end", () => {
      // The line break sits at 28, the sentence end "one." at 38: both fit.
      const text = `${"word ".repeat(5)}end\nNext one. More words follow here`;
      const parts = splitText(text, 50);
      expect(parts[0]).toBe(`${"word ".repeat(5)}end`);
      expect(parts[1]).toBe("Next one. More words follow here");
    });

    it("ends parts after an ideographic full stop", () => {
      const text = "これは最初の文です。".repeat(10);
      const parts = splitText(text, 45);
      for (const part of parts) {
        expect(part.endsWith("。")).toBe(true);
      }
      expect(parts.join("")).toBe(text);
    });

    it("prefers a sentence end over a later word boundary", () => {
      const text =
        "The first sentence ends right here. The second one keeps going on and on.";
      const parts = splitText(text, 50);
      expect(parts[0]).toBe("The first sentence ends right here.");
      expect(parts[1]).toBe("The second one keeps going on and on.");
    });

    it("breaks at a word boundary rather than inside a word", () => {
      const text = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
      const parts = splitText(text, 20);
      for (const part of parts) {
        expect(part.startsWith(" ")).toBe(false);
        expect(part.endsWith(" ")).toBe(false);
      }
      expect(parts.join(" ")).toBe(text);
    });

    it("does not end a part right before punctuation", () => {
      const text = `${"word ".repeat(9)}tail, and more words follow here`;
      const parts = splitText(text, 52);
      expect(parts[1]?.startsWith(",")).toBe(false);
      expect(splitViolations(text, parts, 52)).toEqual([]);
    });

    it("ignores break points in the front half of the window", () => {
      const text = `ab\n${"x".repeat(100)}`;
      const parts = splitText(text, 50);
      // The newline sits at index 2 — taking it would leave a 2-unit part.
      expect(parts[0]?.length).toBe(50);
      expect(splitViolations(text, parts, 50)).toEqual([]);
    });

    it("never breaks at a no-break space", () => {
      const text = `${"a".repeat(30)} ${"b".repeat(30)}`;
      const parts = splitText(text, 40);
      expect(parts[0]).toBe(`${"a".repeat(30)} ${"b".repeat(9)}`);
    });
  });

  describe("Thai", () => {
    it("cuts a long space-free Thai paragraph only at word boundaries", () => {
      const text = thaiParagraph(12_000);
      const boundaries = wordBoundaries(text);
      const parts = splitText(text);

      expect(parts.length).toBeGreaterThanOrEqual(3);
      // Thai has no separators, so the parts are the text, end to end.
      expect(parts.join("")).toBe(text);

      let offset = 0;
      for (const [index, part] of parts.entries()) {
        expect(part.length).toBeLessThanOrEqual(LINE_TEXT_LIMIT);
        if (index < parts.length - 1) {
          // Full parts: the boundary was found in the back half.
          expect(part.length).toBeGreaterThanOrEqual(LINE_TEXT_LIMIT / 2);
        }
        offset += part.length;
        expect(boundaries.has(offset)).toBe(true);
      }
    });

    it("keeps every Thai word whole across many small cuts", () => {
      const text = thaiParagraph(3000);
      const boundaries = wordBoundaries(text);
      const parts = splitText(text, 97);

      expect(parts.join("")).toBe(text);
      let offset = 0;
      for (const part of parts) {
        expect(part.length).toBeLessThanOrEqual(97);
        offset += part.length;
        expect(boundaries.has(offset)).toBe(true);
      }
    });

    it("never separates a Thai consonant from its vowel and tone marks", () => {
      // Thai for "water" is one grapheme cluster built from three code points.
      const text = "น้ำ".repeat(400);
      const parts = splitText(text, 100);
      expect(splitViolations(text, parts, 100)).toEqual([]);
      expect(parts.join("")).toBe(text);
    });

    it("prefers the spaces between Thai phrases when they are in reach", () => {
      const phrase = "สวัสดีครับวันนี้อากาศดีมาก";
      const text = Array.from({ length: 12 }, () => phrase).join(" ");
      const parts = splitText(text, 100);
      for (const part of parts) {
        expect(part.startsWith(" ")).toBe(false);
        expect(part.endsWith(" ")).toBe(false);
      }
      expect(splitViolations(text, parts, 100)).toEqual([]);
    });
  });

  describe("emoji and grapheme clusters", () => {
    it("does not split a surrogate pair at the limit", () => {
      const text = `${"a".repeat(49)}😀b`;
      const parts = splitText(text, 50);
      expect(parts).toEqual(["a".repeat(49), "😀b"]);
    });

    it("keeps a ZWJ family emoji whole when it straddles the cut", () => {
      const family = "👨‍👩‍👧‍👦";
      const text = `${"a".repeat(45)}${family}${"b".repeat(45)}`;
      const parts = splitText(text, 50);
      expect(parts[0]).toBe("a".repeat(45));
      expect(parts[1]?.startsWith(family)).toBe(true);
      expect(parts.join("")).toBe(text);
    });

    it("keeps flag pairs together through a run of flags", () => {
      const text = "🇹🇭🇯🇵🇺🇸".repeat(40);
      const parts = splitText(text, 33);
      expect(splitViolations(text, parts, 33)).toEqual([]);
      expect(parts.join("")).toBe(text);
    });

    it("cuts a single grapheme longer than the limit between code points", () => {
      const text = `e${"́".repeat(20)}`;
      const parts = splitText(text, 5);
      expect(parts.join("")).toBe(text);
      for (const part of parts) {
        expect(part.length).toBeLessThanOrEqual(5);
      }
    });
  });

  describe("CRLF", () => {
    it("breaks before \\r\\n and drops the pair", () => {
      const text = `${"a".repeat(35)}\r\n${"b".repeat(35)}`;
      expect(splitText(text, 50)).toEqual(["a".repeat(35), "b".repeat(35)]);
    });

    it("treats \\r\\n\\r\\n as a paragraph break", () => {
      const text = `${"a".repeat(30)}\r\n\r\n${"b".repeat(10)}\r\n${"c".repeat(30)}`;
      const parts = splitText(text, 60);
      expect(parts[0]).toBe("a".repeat(30));
    });

    it("never leaves \\r at the end of a hard-cut part", () => {
      const text = `${"a".repeat(49)}\r\n${"b".repeat(60)}`;
      for (const part of splitText(text, 50)) {
        expect(part.endsWith("\r")).toBe(false);
        expect(part.startsWith("\n")).toBe(false);
      }
    });
  });

  describe("losslessness", () => {
    const MIXED = [
      "Hello world.",
      "สวัสดีครับ",
      "👍🏽",
      "\n",
      "\n\n",
      "\r\n",
      "a-b",
      "https://example.com/path?q=1",
      "  ",
      "ภาษาไทยไม่มีช่องว่าง",
      "🇹🇭",
      "é",
      "日本語の文。",
      "end!",
    ];

    /** Deterministic pseudo-random text from the pieces above. */
    function mixedText(seed: number, length: number): string {
      let state = seed;
      let text = "";
      while (text.length < length) {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        text += MIXED[state % MIXED.length];
      }
      return text;
    }

    it.each([7, 13, 64, 500])(
      "keeps every non-separator character with a limit of %i",
      (limit) => {
        for (const seed of [1, 2, 3]) {
          const text = mixedText(seed, 4000);
          expect(splitViolations(text, splitText(text, limit), limit)).toEqual(
            []
          );
        }
      }
    );

    it("splits a large text in reasonable time", () => {
      const text = mixedText(42, 300_000);
      const started = Date.now();
      const parts = splitText(text);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(splitViolations(text, parts, LINE_TEXT_LIMIT)).toEqual([]);
    });
  });

  describe("without Intl.Segmenter", () => {
    afterEach(() => {
      vi.resetModules();
    });

    it("falls back to spaces and code-point-safe cuts", async () => {
      vi.resetModules();
      vi.stubGlobal(
        "Intl",
        Object.create(Intl, { Segmenter: { value: undefined } })
      );
      const fallback = await import("../format/text");

      const prose = "alpha beta gamma delta epsilon zeta eta theta";
      expect(fallback.splitText(prose, 20).join(" ")).toBe(prose);

      const emoji = `${"a".repeat(49)}😀b`;
      expect(fallback.splitText(emoji, 50)).toEqual(["a".repeat(49), "😀b"]);

      const crlf = `${"a".repeat(49)}\r\n${"b".repeat(60)}`;
      for (const part of fallback.splitText(crlf, 50)) {
        expect(part.endsWith("\r")).toBe(false);
      }
    });
  });
});
