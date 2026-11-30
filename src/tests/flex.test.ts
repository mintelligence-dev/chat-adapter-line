import { describe, expect, it } from "vitest";
import { truncate } from "../format/flex";

const graphemes = new Intl.Segmenter("th", { granularity: "grapheme" });

/** UTF-16 offsets where a grapheme cluster ends. */
function clusterEnds(text: string): Set<number> {
  const ends = new Set<number>([0]);
  for (const { index, segment } of graphemes.segment(text)) {
    ends.add(index + segment.length);
  }
  return ends;
}

describe("truncate", () => {
  it("leaves text within the limit alone", () => {
    expect(truncate("สวัสดี", 6)).toBe("สวัสดี");
    expect(truncate("", 20)).toBe("");
  });

  it("cuts ASCII to exactly the limit, ending with an ellipsis", () => {
    expect(truncate("a".repeat(50), 40)).toBe(`${"a".repeat(39)}…`);
  });

  it("never strands a Thai vowel or tone mark from its consonant", () => {
    // "View promotion details": 30 units, and unit 19 is a tone mark, so a
    // naive cut at a 20-character quick reply label would split a cluster.
    const label = "ดูรายละเอียดโปรโมชั่นเพิ่มเติม";
    expect(clusterEnds(label).has(19)).toBe(false);

    const clipped = truncate(label, 20);
    const kept = clipped.slice(0, -1);
    expect(clipped.length).toBeLessThanOrEqual(20);
    expect(clipped.endsWith("…")).toBe(true);
    expect(label.startsWith(kept)).toBe(true);
    expect(clusterEnds(label).has(kept.length)).toBe(true);
  });

  it("keeps emoji and emoji sequences whole", () => {
    const family = "👨‍👩‍👧‍👦";
    expect(truncate(`ab${family}cd`, 10)).toBe("ab…");
    expect(truncate("👍👍👍", 4)).toBe("👍…");
  });

  it("returns at most `limit` units even when the limit fits no text", () => {
    expect(truncate("abc", 1)).toBe("…");
    expect(truncate("abc", 0)).toBe("");
  });
});
