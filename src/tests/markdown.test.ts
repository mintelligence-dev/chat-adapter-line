import {
  Actions,
  type AdapterPostableMessage,
  Button,
  Card,
  CardLink,
  CardText,
  Divider,
  Field,
  Fields,
  LinkButton,
  parseMarkdown,
  Section,
  Table,
} from "chat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectDefinitions,
  convertLineEmoji,
  isBareUrl,
  isEmptyNode,
  LineFormatConverter,
  markdownToLineText,
  THEMATIC_BREAK_TEXT,
} from "../format/markdown";

const converter = new LineFormatConverter();

/** Parse real Markdown and flatten it the way outbound posts are. */
const flatten = (markdown: string): string =>
  converter.fromAst(parseMarkdown(markdown));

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

describe("LineFormatConverter.fromAst", () => {
  describe("inline formatting", () => {
    it("drops emphasis, strong, and strikethrough markers", () => {
      expect(flatten("**bold** _italic_ ~~gone~~ ***both***")).toBe(
        "bold italic gone both"
      );
    });

    it("keeps inline code verbatim, markers inside it included", () => {
      expect(flatten("run `a_b * c` now")).toBe("run a_b * c now");
    });

    it("leaves no stray escapes behind", () => {
      expect(flatten("snake\\_case, 2 \\* 3, \\# not a heading")).toBe(
        "snake_case, 2 * 3, # not a heading"
      );
      expect(flatten("file_name_here and C:\\\\path")).toBe(
        "file_name_here and C:\\path"
      );
    });

    it("keeps soft and hard line breaks as newlines", () => {
      expect(flatten("line one\nline two")).toBe("line one\nline two");
      expect(flatten("hard  \nbreak\\\nagain")).toBe("hard\nbreak\nagain");
    });

    it("turns <br> into a newline and keeps other inline HTML", () => {
      expect(flatten("a<br>b<br/>c")).toBe("a\nb\nc");
      expect(flatten("x <kbd>Ctrl</kbd>")).toBe("x <kbd>Ctrl</kbd>");
    });
  });

  describe("links and images", () => {
    it("writes labeled links as `label (url)`", () => {
      expect(flatten("Read [the docs](https://example.com/docs).")).toBe(
        "Read the docs (https://example.com/docs)."
      );
    });

    it("writes bare and autolinked URLs once", () => {
      expect(flatten("see https://example.com/a_b now")).toBe(
        "see https://example.com/a_b now"
      );
      expect(flatten("<https://example.com/x>")).toBe("https://example.com/x");
      expect(flatten("visit www.example.com today")).toBe(
        "visit www.example.com today"
      );
      expect(flatten("mail me@example.com")).toBe("mail me@example.com");
      expect(flatten("[https://x.com](https://x.com/)")).toBe("https://x.com");
    });

    it("falls back to the URL for an empty label", () => {
      expect(flatten("[](https://example.com)")).toBe("https://example.com");
    });

    it("writes images as `alt (url)`, or the URL alone", () => {
      expect(flatten("![chart](https://img.example/c.png)")).toBe(
        "chart (https://img.example/c.png)"
      );
      expect(flatten("![](https://img.example/c.png)")).toBe(
        "https://img.example/c.png"
      );
    });

    it("collapses an image inside a link to its alt text", () => {
      expect(
        flatten("[![logo](https://img.example/l.png)](https://example.com)")
      ).toBe("logo (https://example.com)");
    });

    it("resolves reference-style links and drops their definitions", () => {
      const markdown =
        "See [the spec][spec] and ![diagram][img].\n\n[spec]: https://spec.example\n[img]: https://img.example/d.png";
      expect(flatten(markdown)).toBe(
        "See the spec (https://spec.example) and diagram (https://img.example/d.png)."
      );
    });
  });

  describe("blocks", () => {
    it("separates paragraphs with exactly one blank line", () => {
      expect(flatten("first\n\n\n\nsecond")).toBe("first\n\nsecond");
    });

    it("puts headings on their own line as plain text", () => {
      expect(flatten("# Title\nBody text\n## *Sub* title")).toBe(
        "Title\n\nBody text\n\nSub title"
      );
    });

    it("keeps code blocks verbatim, indentation and markers included", () => {
      const code = "const a = **b**;\n  if (x_y) {\n    return `z`;\n  }";
      expect(flatten(`Intro\n\n\`\`\`ts\n${code}\n\`\`\``)).toBe(
        `Intro\n\n${code}`
      );
    });

    it("renders a thematic break as a short line", () => {
      expect(flatten("above\n\n---\n\nbelow")).toBe(
        `above\n\n${THEMATIC_BREAK_TEXT}\n\nbelow`
      );
    });

    it("prefixes blockquote lines so they still read as quotes", () => {
      expect(flatten("> quoted\n> line\n>\n> > nested")).toBe(
        "> quoted\n> line\n>\n> > nested"
      );
    });
  });

  describe("lists", () => {
    it("uses bullets for unordered lists", () => {
      expect(flatten("- apples\n- pears")).toBe("• apples\n• pears");
    });

    it("numbers ordered lists from their start", () => {
      expect(flatten("1. one\n2. two")).toBe("1. one\n2. two");
      expect(flatten("7. seven\n8. eight")).toBe("7. seven\n8. eight");
    });

    it("indents nested lists one level per depth", () => {
      expect(flatten("- fruit\n  - apple\n    - green\n- veg")).toBe(
        "• fruit\n   ◦ apple\n      ▪ green\n• veg"
      );
      expect(flatten("1. setup\n   1. install\n   2. configure\n2. run")).toBe(
        "1. setup\n   1. install\n   2. configure\n2. run"
      );
    });

    it("indents the wrapped content of a list item under its marker", () => {
      expect(flatten("1. first\n\n   more about it\n2. second")).toBe(
        "1. first\n   more about it\n2. second"
      );
      expect(flatten("- step\n\n  ```\n  npm i\n  ```")).toBe(
        "• step\n   npm i"
      );
    });

    it("shows task list checkboxes", () => {
      expect(flatten("- [ ] todo\n- [x] done")).toBe("☐ todo\n☑ done");
      expect(flatten("1. [x] shipped")).toBe("1. ☑ shipped");
    });
  });

  describe("tables", () => {
    it("renders each row as `Header: value` lines", () => {
      const markdown =
        "| Name | Age |\n| --- | --: |\n| Alice | 30 |\n| **Bob** | 25 |";
      expect(flatten(markdown)).toBe(
        "Name: Alice\nAge: 30\n\nName: Bob\nAge: 25"
      );
    });

    it("handles empty headers, empty cells, and <br> inside cells", () => {
      const markdown =
        "|  | Status |\n| --- | --- |\n| api | ok<br>since 9:00 |\n| web |  |";
      expect(flatten(markdown)).toBe(
        "api\nStatus: ok\nsince 9:00\n\nweb\nStatus:"
      );
    });

    it("keeps a header-only table readable", () => {
      expect(flatten("| A | B |\n| - | - |")).toBe("A | B");
    });
  });

  describe("footnotes", () => {
    it("keeps footnote references and definitions", () => {
      expect(flatten("Fact[^1].\n\n[^1]: Source here.")).toBe(
        "Fact[1].\n\n[1] Source here."
      );
    });
  });

  it("does not convert emoji placeholders (fromAst stays lossless)", () => {
    expect(flatten("hi {{emoji:wave}}")).toBe("hi {{emoji:wave}}");
  });
});

describe("LineFormatConverter.toAst", () => {
  it("does not interpret Markdown", () => {
    for (const text of ["1. foo", "* x", "- y", "> q", "# h", "**b**", "`c`"]) {
      expect(converter.toAst(text)).toEqual({
        children: [
          { children: [{ type: "text", value: text }], type: "paragraph" },
        ],
        type: "root",
      });
    }
  });

  it("turns newlines into break nodes and blank lines into paragraphs", () => {
    expect(converter.toAst("a\nb\n\nc").children).toEqual([
      {
        children: [
          { type: "text", value: "a" },
          { type: "break" },
          { type: "text", value: "b" },
        ],
        type: "paragraph",
      },
      { children: [{ type: "text", value: "c" }], type: "paragraph" },
    ]);
  });

  it("returns an empty root for empty text", () => {
    expect(converter.toAst("")).toEqual({ children: [], type: "root" });
  });

  const ROUND_TRIP_INPUTS = [
    "",
    " ",
    "   ",
    "\n",
    "\n\nx",
    "x\n\n",
    "a\n\nb",
    "a\n\n\nb",
    "a\n\n\n\nb",
    "a\n \nb",
    "a\r\n\r\nb",
    "line\r\nline",
    "1. foo",
    "* x",
    "*",
    "> q",
    "# h",
    "---",
    "a\\_b",
    "**not bold**",
    "[label](https://example.com)",
    "<b>html</b>",
    "{{emoji:wave}}",
    "  leading and trailing  ",
    "\ttabs\tinside",
    "สวัสดีครับ วันนี้อากาศดีมาก\n\nขอบคุณครับ",
    "family 👨‍👩‍👧‍👦 flag 🇹🇭 skin 👍🏽",
    "| a | b |\n| - | - |",
    "```\ncode\n```",
  ];

  it.each(ROUND_TRIP_INPUTS)("round-trips %j exactly", (text) => {
    expect(converter.fromAst(converter.toAst(text))).toBe(text);
  });

  it.each(ROUND_TRIP_INPUTS)("extracts %j as plain text unchanged", (text) => {
    expect(converter.extractPlainText(text)).toBe(text);
  });
});

describe("LineFormatConverter.renderPostable", () => {
  it("passes strings through with emoji placeholders as Unicode", () => {
    expect(converter.renderPostable("Thanks {{emoji:thumbs_up}} **raw**")).toBe(
      "Thanks 👍 **raw**"
    );
  });

  it("passes raw text through with emoji placeholders as Unicode", () => {
    expect(converter.renderPostable({ raw: "_keep_ {{emoji:fire}}" })).toBe(
      "_keep_ 🔥"
    );
  });

  it("flattens markdown and converts emoji", () => {
    expect(
      converter.renderPostable({ markdown: "**Done** {{emoji:wave}}" })
    ).toBe("Done 👋");
  });

  it("flattens an AST and converts emoji", () => {
    expect(
      converter.renderPostable({ ast: parseMarkdown("_hi_ {{emoji:rocket}}") })
    ).toBe("hi 🚀");
  });

  it("prefers a card's fallback text", () => {
    const card = Card({ title: "Ignored" });
    expect(
      converter.renderPostable({ card, fallbackText: "Order {{emoji:fire}}" })
    ).toBe("Order 🔥");
  });

  it("renders cards as plain text without Markdown markers", () => {
    const card = Card({
      children: [
        CardText("Your order is **ready** {{emoji:thumbs_up}}"),
        Fields([Field({ label: "Total", value: "฿120" })]),
        Divider(),
        CardLink({ label: "Receipt", url: "https://shop.example/r/1" }),
        Table({ headers: ["Item", "Qty"], rows: [["Tea", "2"]] }),
        Section([CardText("Pickup at counter 3")]),
        Actions([
          Button({ id: "ok", label: "OK" }),
          LinkButton({ label: "Open", url: "https://shop.example" }),
        ]),
      ],
      subtitle: "Order #42",
      title: "Café Line",
    });

    const text = converter.renderPostable(card);
    expect(text).toBe(
      [
        "Café Line",
        "Order #42",
        "Your order is ready 👍",
        "Total: ฿120",
        THEMATIC_BREAK_TEXT,
        "Receipt (https://shop.example/r/1)",
        "Item: Tea\nQty: 2",
        "Pickup at counter 3",
      ].join("\n")
    );
    expect(text).not.toContain("**");
    expect(converter.renderPostable({ card })).toBe(text);
  });

  it("rejects input that is not a postable", () => {
    expect(() =>
      converter.renderPostable({} as unknown as AdapterPostableMessage)
    ).toThrow();
  });
});

describe("markdownToLineText", () => {
  it("renders Markdown as LINE plain text", () => {
    expect(
      markdownToLineText("**Total**: [receipt](https://example.com/r/1)")
    ).toBe("Total: receipt (https://example.com/r/1)");
  });

  it("converts emoji placeholders", () => {
    expect(markdownToLineText("Great job {{emoji:thumbs_up}}")).toBe(
      "Great job 👍"
    );
  });

  it("keeps Thai text intact", () => {
    expect(markdownToLineText("## สรุป\n\n- **ราคา** 120 บาท")).toBe(
      "สรุป\n\n• ราคา 120 บาท"
    );
  });
});

describe("helpers", () => {
  it("convertLineEmoji maps placeholders to Unicode", () => {
    expect(convertLineEmoji("{{emoji:wave}} hi {{emoji:heart}}")).toBe(
      "👋 hi ❤️"
    );
  });

  it("isBareUrl recognises autolinks and scheme-less labels", () => {
    expect(isBareUrl("https://a.example", "https://a.example")).toBe(true);
    expect(isBareUrl("www.a.example", "http://www.a.example")).toBe(true);
    expect(isBareUrl("me@a.example", "mailto:me@a.example")).toBe(true);
    expect(isBareUrl("a.example", "https://a.example/")).toBe(true);
    expect(isBareUrl("Docs", "https://a.example/docs")).toBe(false);
  });

  it("collectDefinitions keeps the first definition of an identifier", () => {
    const ast = parseMarkdown(
      "[a]: https://first.example\n[a]: https://second.example"
    );
    expect(collectDefinitions(ast).get("a")?.url).toBe("https://first.example");
  });

  it("isEmptyNode flags nodes without text of their own", () => {
    expect(isEmptyNode({ type: "thematicBreak" })).toBe(true);
    expect(isEmptyNode({ type: "text", value: "x" })).toBe(false);
  });
});
