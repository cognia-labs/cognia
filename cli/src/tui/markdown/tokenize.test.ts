/**
 * @jest-environment node
 */
import {
  blocksToLines,
  CODE_HIGHLIGHT_CHUNK,
  CODE_HIGHLIGHT_CONTEXT,
  inlineToSpans,
  orderedMarker,
  renderMathUnicode,
  StreamingMarkdownTokenizer,
  toAlpha,
  toRoman,
  tokenizeMarkdown,
} from "./tokenize"
import type { MdLine, MdSpan } from "./types"

type InlineTokens = Parameters<typeof inlineToSpans>[0]
type BlockTokens = Parameters<typeof blocksToLines>[0]

function spansOf(line: MdLine | undefined): MdSpan[] {
  return line && "spans" in line ? line.spans : []
}

describe("tokenizeMarkdown", () => {
  it("returns [] for empty input", () => {
    expect(tokenizeMarkdown("")).toEqual([])
  })

  it("parses heading level and text", () => {
    const lines = tokenizeMarkdown("### Title")
    expect(lines[0]).toMatchObject({ kind: "heading", level: 3 })
    expect(spansOf(lines[0])[0].text).toBe("Title")
  })

  it("parses a GFM table into a table line with header, rows and alignment", () => {
    const src = ["| Name | Age |", "| :--- | ---: |", "| Ann | 30 |", "| Bob | 25 |"].join("\n")
    const lines = tokenizeMarkdown(src)
    const table = lines.find((l) => l.kind === "table")
    expect(table).toBeDefined()
    if (!table || table.kind !== "table") throw new Error("no table")
    expect(table.header.map((cell) => cell.map((s) => s.text).join(""))).toEqual(["Name", "Age"])
    expect(table.rows).toHaveLength(2)
    expect(table.rows[0].map((cell) => cell.map((s) => s.text).join(""))).toEqual(["Ann", "30"])
    expect(table.align).toEqual(["left", "right"])
  })

  it("parses inline emphasis, code, strikethrough and links", () => {
    const lines = tokenizeMarkdown("a **b** _c_ `d` ~~e~~ [f](http://x)")
    const spans = spansOf(lines[0])
    expect(spans.find((s) => s.text === "b")).toMatchObject({ bold: true })
    expect(spans.find((s) => s.text === "c")).toMatchObject({ italic: true })
    expect(spans.find((s) => s.text === "d")).toMatchObject({ code: true })
    expect(spans.find((s) => s.text === "e")).toMatchObject({ strike: true })
    expect(spans.find((s) => s.text === "f")).toMatchObject({ link: "http://x" })
  })

  it("splits a fenced code block into per-line code lines with the language", () => {
    const lines = tokenizeMarkdown("```ts\nconst x = 1\nconst y = 2\n```")
    const code = lines.filter((l) => l.kind === "code")
    expect(code).toHaveLength(2)
    expect(code[0]).toMatchObject({ kind: "code", lang: "ts", text: "const x = 1" })
  })

  it("flags the first and last lines of a fenced code block for framing", () => {
    const code = tokenizeMarkdown("```ts\na\nb\nc\n```").filter((l) => l.kind === "code") as Array<{
      first?: boolean
      last?: boolean
    }>
    expect(code).toHaveLength(3)
    expect(code[0]).toMatchObject({ first: true })
    expect(code[0].last).toBeUndefined()
    expect(code[1].first).toBeUndefined()
    expect(code[1].last).toBeUndefined()
    expect(code[2]).toMatchObject({ last: true })
    expect(code[2].first).toBeUndefined()
  })

  it("renders blockquotes", () => {
    const lines = tokenizeMarkdown("> quoted text")
    expect(lines.some((l) => l.kind === "blockquote")).toBe(true)
  })

  it("stamps the block's widest display width on its boundary lines only", () => {
    // "const yy = 22" is 13 columns and the longest line. The frame is drawn on
    // the first and last line; a line between never depends on the widest one.
    const code = tokenizeMarkdown("```ts\nx\nconst yy = 22\nz\n```").filter(
      (l) => l.kind === "code"
    ) as Array<{ width?: number }>
    expect(code).toHaveLength(3)
    expect(code[0].width).toBe(13)
    expect(code[1].width).toBeUndefined()
    expect(code[2].width).toBe(13)
  })

  it("counts CJK code lines as double-width when sizing the block", () => {
    // "模型" is 4 display columns even though it is 2 code units.
    const code = tokenizeMarkdown("```\n模型\n```").filter((l) => l.kind === "code") as Array<{
      width?: number
    }>
    expect(code[0].width).toBe(4)
  })

  it("assigns depth 1 to a top-level quote and 2 to a nested quote", () => {
    const lines = tokenizeMarkdown("> outer\n>\n> > inner") as Array<{
      kind: string
      depth?: number
      spans?: Array<{ text: string }>
    }>
    const quotes = lines.filter((l) => l.kind === "blockquote")
    const outer = quotes.find((q) => (q.spans ?? []).some((s) => s.text.includes("outer")))
    const inner = quotes.find((q) => (q.spans ?? []).some((s) => s.text.includes("inner")))
    expect(outer?.depth).toBe(1)
    expect(inner?.depth).toBe(2)
  })

  it("renders unordered and ordered lists with markers", () => {
    const ul = tokenizeMarkdown("- one\n- two")
    const ulItems = ul.filter((l) => l.kind === "listitem")
    expect(ulItems).toHaveLength(2)
    expect(ulItems[0]).toMatchObject({ ordered: false, marker: "•" })

    const ol = tokenizeMarkdown("1. first\n2. second")
    const olItems = ol.filter((l) => l.kind === "listitem")
    expect(olItems[0]).toMatchObject({ ordered: true, marker: "1." })
    expect(olItems[1]).toMatchObject({ marker: "2." })
  })

  it("marks GFM task-list items with their checked state", () => {
    const lines = tokenizeMarkdown("- [x] done\n- [ ] todo\n- plain")
    const items = lines.filter((l) => l.kind === "listitem") as Array<{
      checked?: boolean
      spans: Array<{ text: string }>
    }>
    expect(items).toHaveLength(3)
    expect(items[0].checked).toBe(true)
    expect(items[0].spans.map((s) => s.text).join("")).toBe("done")
    expect(items[1].checked).toBe(false)
    // A non-task bullet carries no `checked` flag.
    expect(items[2].checked).toBeUndefined()
  })

  it("indents nested lists by depth", () => {
    const lines = tokenizeMarkdown("- top\n  - nested")
    const items = lines.filter((l) => l.kind === "listitem") as Array<{ depth: number }>
    expect(items.some((i) => i.depth === 1)).toBe(true)
  })

  it("renders a horizontal rule", () => {
    const lines = tokenizeMarkdown("text\n\n---\n\nmore")
    expect(lines.some((l) => l.kind === "rule")).toBe(true)
  })

  it("tolerates an unterminated streaming code fence without throwing", () => {
    expect(() => tokenizeMarkdown("```js\nconst half = ")).not.toThrow()
    const lines = tokenizeMarkdown("```js\nconst half = ")
    expect(lines.length).toBeGreaterThan(0)
  })

  it("emits blank lines for paragraph spacing", () => {
    const lines = tokenizeMarkdown("a\n\nb")
    expect(lines.some((l) => l.kind === "blank")).toBe(true)
  })

  it("collapses multiple blank lines into a single blank line", () => {
    const lines = tokenizeMarkdown("a\n\n\n\nb")
    const blanks = lines.filter((l) => l.kind === "blank")
    expect(blanks).toHaveLength(1)
  })

  it("drops a trailing blank line at the end of the output", () => {
    const lines = tokenizeMarkdown("a\n\n")
    expect(lines[lines.length - 1]?.kind).not.toBe("blank")
  })

  it("hugs a heading to the block beneath it, but keeps the blank above it", () => {
    const lines = tokenizeMarkdown("Intro.\n\n# Findings\n\nDetails.")
    expect(lines.map((l) => l.kind)).toEqual(["paragraph", "blank", "heading", "paragraph"])
  })

  it("suppresses every blank between a heading and its content", () => {
    const lines = tokenizeMarkdown("# H\n\n\n\nbody")
    expect(lines.map((l) => l.kind)).toEqual(["heading", "paragraph"])
  })

  it("preserves an explicit hard line break", () => {
    const lines = tokenizeMarkdown("a  \nb")
    const spans = spansOf(lines[0])
    expect(spans.some((s) => s.text === "\n")).toBe(true)
  })

  it("decodes common HTML entities in prose so the terminal shows real characters", () => {
    const lines = tokenizeMarkdown("it&#39;s a &quot;test&quot; with &amp; &lt; &gt;")
    const text = spansOf(lines[0])
      .map((s) => s.text)
      .join("")
    expect(text).toBe('it\'s a "test" with & < >')
  })

  it("decodes decimal and hexadecimal numeric entities", () => {
    const lines = tokenizeMarkdown("&#65; &#x42;")
    const text = spansOf(lines[0])
      .map((s) => s.text)
      .join("")
    expect(text).toBe("A B")
  })

  it("leaves HTML entities untouched inside inline code spans", () => {
    const lines = tokenizeMarkdown("`&#39;`")
    const spans = spansOf(lines[0])
    expect(spans).toHaveLength(1)
    // Code is verbatim: marked@18 hands back the source text unescaped, so the
    // entity must survive as the five characters the author typed.
    expect(spans[0]).toMatchObject({ text: "&#39;", code: true })
  })

  it("leaves HTML entities untouched inside fenced code blocks", () => {
    const lines = tokenizeMarkdown('```html\n<a href="x">&amp;</a>\n```')
    const code = lines.filter((l) => l.kind === "code")
    expect(code).toHaveLength(1)
    expect(code[0]).toMatchObject({ text: '<a href="x">&amp;</a>' })
  })

  it("carries nested bold+italic emphasis on a span", () => {
    const lines = tokenizeMarkdown("**_x_**")
    const spans = spansOf(lines[0])
    expect(spans.find((s) => s.text === "x")).toMatchObject({ bold: true, italic: true })
  })

  it("honours an ordered list start offset", () => {
    const lines = tokenizeMarkdown("3. third\n4. fourth")
    const items = lines.filter((l) => l.kind === "listitem") as Array<{ marker: string }>
    expect(items[0].marker).toBe("3.")
    expect(items[1].marker).toBe("4.")
  })

  it("cycles the ordered-list numbering scheme by depth (1. → a. → i.)", () => {
    const src = "1. top\n   1. mid-a\n   2. mid-b\n      1. deep-i\n      2. deep-ii"
    const items = tokenizeMarkdown(src).filter((l) => l.kind === "listitem") as Array<{
      marker: string
      depth: number
    }>
    const at = (d: number) => items.filter((i) => i.depth === d).map((i) => i.marker)
    expect(at(0)).toEqual(["1."])
    expect(at(1)).toEqual(["a.", "b."])
    expect(at(2)).toEqual(["i.", "ii."])
  })

  it("falls back to plain text for an unknown block type (raw HTML)", () => {
    const lines = tokenizeMarkdown("<div>raw</div>")
    expect(lines.some((l) => l.kind === "paragraph")).toBe(true)
  })

  it("renders a list item whose only child is a nested list", () => {
    const lines = tokenizeMarkdown("- - x")
    const items = lines.filter((l) => l.kind === "listitem")
    // The outer item (no own text) plus the nested item.
    expect(items.length).toBeGreaterThanOrEqual(2)
    expect(items.some((l) => (l as { depth: number }).depth === 1)).toBe(true)
  })

  it("degrades to plain paragraphs when the lexer throws", () => {
    jest.isolateModules(() => {
      jest.doMock("marked", () => ({
        lexer: () => {
          throw new Error("boom")
        },
      }))
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- isolateModules needs a sync re-require under the mock
      const { tokenizeMarkdown: tk } = require("./tokenize") as typeof import("./tokenize")
      expect(tk("solo")).toEqual([{ kind: "paragraph", spans: [{ text: "solo" }] }])
    })
    jest.dontMock("marked")
  })
})

// Direct helper tests for the defensive fallbacks that partial mid-stream tokens
// (or sparse synthetic trees) exercise but a well-formed markdown string won't.
describe("inlineToSpans (defensive)", () => {
  it("returns [] for undefined tokens", () => {
    expect(inlineToSpans(undefined)).toEqual([])
  })

  it("uses href as link text when no label is present", () => {
    expect(inlineToSpans([{ type: "link", href: "u" }] as InlineTokens)).toEqual([
      { text: "u", link: "u" },
    ])
  })

  it("applies carried emphasis flags to a link label", () => {
    expect(
      inlineToSpans([{ type: "link", text: "t", href: "u" }] as InlineTokens, { bold: true })
    ).toEqual([{ text: "t", link: "u", bold: true }])
  })

  it("falls back to empty text for a text token missing text and raw", () => {
    expect(inlineToSpans([{ type: "text" }] as InlineTokens)).toEqual([{ text: "" }])
  })
})

describe("ordered-marker helpers", () => {
  it("toAlpha is bijective base-26", () => {
    expect(toAlpha(1)).toBe("a")
    expect(toAlpha(26)).toBe("z")
    expect(toAlpha(27)).toBe("aa")
    expect(toAlpha(0)).toBe("a") // clamped
  })

  it("toRoman builds lowercase numerals", () => {
    expect(toRoman(1)).toBe("i")
    expect(toRoman(4)).toBe("iv")
    expect(toRoman(9)).toBe("ix")
    expect(toRoman(14)).toBe("xiv")
    expect(toRoman(0)).toBe("i") // clamped
  })

  it("orderedMarker switches scheme by depth", () => {
    expect(orderedMarker(2, 0)).toBe("2.")
    expect(orderedMarker(2, 1)).toBe("b.")
    expect(orderedMarker(2, 5)).toBe("ii.")
  })
})

describe("blocksToLines (defensive)", () => {
  it("defaults heading depth to 1", () => {
    expect(blocksToLines([{ type: "heading", tokens: [] }] as BlockTokens)[0]).toMatchObject({
      kind: "heading",
      level: 1,
    })
  })

  it("handles a code token with no language or text", () => {
    expect(blocksToLines([{ type: "code" }] as BlockTokens)[0]).toEqual({
      kind: "code",
      lang: undefined,
      text: "",
      width: 0,
      highlightText: "",
      highlightIndex: 0,
      first: true,
      last: true,
    })
  })

  it("handles a blockquote whose inner line has no spans", () => {
    const lines = blocksToLines([{ type: "blockquote", tokens: [{ type: "hr" }] }] as BlockTokens)
    expect(lines[0]).toEqual({ kind: "blockquote", depth: 1, spans: [], child: { kind: "rule" } })
  })

  it("handles a list with no items and a non-numeric start", () => {
    expect(blocksToLines([{ type: "list", ordered: true, start: "" }] as BlockTokens)).toEqual([])
  })

  it("falls back to item.text for an item with no inline blocks", () => {
    const lines = blocksToLines([{ type: "list", items: [{ text: "bare" }] }] as BlockTokens)
    expect(lines[0]).toMatchObject({ kind: "listitem", spans: [{ text: "bare" }] })
  })

  it("yields an empty-span item when item.text is also missing", () => {
    const lines = blocksToLines([{ type: "list", items: [{}] }] as BlockTokens)
    expect(lines[0]).toMatchObject({ kind: "listitem", spans: [] })
  })

  it("builds a table line from cells without inline tokens (plain-text fallback)", () => {
    const lines = blocksToLines([
      { type: "table", header: [{ text: "H" }], rows: [[{ text: "R" }]], align: ["center"] },
    ] as BlockTokens)
    expect(lines[0]).toEqual({
      kind: "table",
      header: [[{ text: "H" }]],
      rows: [[[{ text: "R" }]]],
      align: ["center"],
    })
  })

  it("tolerates a table token with no header, rows, or align", () => {
    const lines = blocksToLines([{ type: "table" }] as BlockTokens)
    expect(lines[0]).toEqual({ kind: "table", header: [], rows: [], align: [] })
  })
})

describe("rich block preservation", () => {
  it("keeps continuation paragraphs, quoted tasks, and fenced diffs inside lists", () => {
    const lines = tokenizeMarkdown(
      "- first\n\n  continuation\n\n  > - [x] quoted task\n\n  ~~~diff file.patch\n  -old\n  +new\n  ~~~"
    )
    expect(lines[0]).toMatchObject({ kind: "listitem" })
    expect(lines).toContainEqual(
      expect.objectContaining({
        kind: "indent",
        child: expect.objectContaining({ kind: "paragraph", spans: [{ text: "continuation" }] }),
      })
    )
    expect(JSON.stringify(lines)).toContain('"checked":true')
    expect(JSON.stringify(lines)).toContain('"lang":"diff"')
    expect(JSON.stringify(lines)).toContain("+new")
  })

  it("keeps nested link emphasis and image descriptions with targets", () => {
    const spans = spansOf(
      tokenizeMarkdown(
        "[**bold** and \u0060code\u0060](https://x.test) ![diagram](./map.png) ![](empty.png)"
      )[0]
    )
    expect(spans).toContainEqual(
      expect.objectContaining({ text: "bold", bold: true, link: "https://x.test" })
    )
    expect(spans).toContainEqual(
      expect.objectContaining({ text: "code", code: true, link: "https://x.test" })
    )
    expect(spans).toContainEqual(
      expect.objectContaining({ text: "[image: diagram]", link: "./map.png" })
    )
    expect(spans).toContainEqual(expect.objectContaining({ text: "[image]", link: "empty.png" }))
  })

  it("never reintroduces controls through entities or throws on invalid scalars", () => {
    const src = "&#27;[2J &#x9b;31m &#1114112; &#xD800; [safe](https://x.test/&#7;)"
    const rendered = JSON.stringify(tokenizeMarkdown(src))
    expect(rendered).not.toMatch(/\\u001b|\\u0007|\u009b/)
    expect(rendered).toContain("�")
  })

  it("accepts every streaming prefix of nested content without losing the final blocks", () => {
    const src =
      "> - [x] done\n>\n> \u0060\u0060\u0060diff\n> -old\n> +new\n> \u0060\u0060\u0060\n\n[**docs**](https://x.test)"
    for (let i = 0; i <= src.length; i++)
      expect(() => tokenizeMarkdown(src.slice(0, i))).not.toThrow()
    expect(JSON.stringify(tokenizeMarkdown(src))).toContain("+new")
  })
})

it("renders loose task checkboxes once and preserves continuation text", () => {
  const lines = tokenizeMarkdown("- [x] task\n\n  continuation")
  expect(lines[0]).toMatchObject({ kind: "listitem", checked: true, spans: [{ text: "task" }] })
  expect(JSON.stringify(lines)).not.toContain("[x]")
})

it("degrades LaTeX math symbols to Unicode without touching currency or shell vars (P23)", () => {
  expect(renderMathUnicode("Cost is $5 and $100, path $HOME/bin")).toBe(
    "Cost is $5 and $100, path $HOME/bin"
  )
  expect(renderMathUnicode("Area $\\pi r^2$ and $\\alpha \\le \\beta$")).toBe("Area π r² and α ≤ β")
  expect(renderMathUnicode("$$\\sum_{i} x_i \\to \\infty$$")).toBe("∑ᵢ xᵢ → ∞")
})

describe("StreamingMarkdownTokenizer", () => {
  /** Documents whose blocks end, continue, or change meaning as text arrives. */
  const corpus: Record<string, string> = {
    tightList: Array.from({ length: 30 }, (_, i) => `- Output ${i} **snippet** of text.`).join(
      "\n"
    ),
    orderedBlankJoin: "1. a\n2. b\n\n10. c\n11. d\n\nafter para\n\n- x\n- y",
    lazyOrderedJoin: "1. a\n1. b\n\n1. c\n\n1. d",
    looseLater: "- a\n- b\n- c\n\n- d\n- e\n\nend",
    looseFlip: "- a\n  # h\n  **after** text\n- b\n- x\n\n- c\n- d",
    nested:
      "- top\n  - nested 1\n  - nested 2\n- back\n  lazy\nlazy line\n- last\n\n  para in item\n\n- final",
    fences:
      "Intro\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\nAfter fence\n\n~~~\nunclosed tilde\n\nstill code",
    fenceInItem:
      "- item\n\n  ```\n  code\n\n  more\n  ```\n- next\n\n  - sub\n\n    sub para\n- last",
    listThenFence: "- a\n- b\n\n```\ncode\n\nmore",
    table: "| a | b |\n|---|:-:|\n| 1 | 2 |\n| 3 | 4 |\n\nAfter table\n\n| x |\n|---|\n| y |",
    setext: "Title\n=====\n\nPara\n---\n\nPara two\n\n---\n\n***",
    quotes: "> quote one\n> still\nlazy\n\n> second\n>> nested\n\nplain",
    html: "<div>\nblock\n\n</div>\n\n<!-- comment\n\nstill comment -->\n\nafter\n\n<pre>\nx\n\ny\n</pre>\n\nz",
    indented: "Para\n\n    code 1\n\n    code 2\n\n  not code\n\n    code again",
    linkDefinition:
      "See [docs][d] and [x].\n\n- a\n- b\n\n[d]: http://example.test\n[x]: http://x.test\n\nmore [d]",
    // A15: definitions inside containers and with labels over several lines.
    quotedDefinition: "[doc]\n\n> [doc]: https://example.com\n\nafter [doc]",
    itemDefinition: "[x] first\n\n- a\n- [x]: http://x.test\n\n- b\n\nlast [x]",
    multilineLabel: "[foo bar] early\n\npara\n\n[foo\nbar]: http://e.test\n\nlate [foo bar]",
    nestedQuoteDefinition: "> > [q]: http://q.test\n\n[q] and [q][]",
    tasks: "- [ ] one\n- [x] two\n\n- [ ] loose three\n- four",
    mixedMarkers: "- a\n- b\n* c\n* d\n+ e\n\n1) x\n2) y\n3. z",
    dashToRule: "- a\n- b\n---\nafter\n\n1. x\n2. y\n1.5 not an item\n\n* p\n* q\n* * *\nend",
    emptyItems: "-\n- a\n-\n\n- b\n\n1.\n2. c",
    cjkAndCrlf:
      "## 标题\r\n\r\n- 中文 **粗体**\r\n- 第二项\r\n\r\n| 列 | 值 |\r\n|---|---|\r\n| 甲 | 乙 |",
    spaces: "a\n   \nb\n\t\n- x\n   \n- y\n  \nend   ",
  }

  function streamMatches(src: string, chunks: number[]): void {
    const streamer = new StreamingMarkdownTokenizer()
    for (let at = 0, k = 0; at < src.length;) {
      at = Math.min(src.length, at + chunks[k++ % chunks.length])
      const prefix = src.slice(0, at)
      expect({ prefix, lines: streamer.tokenize(prefix) }).toEqual({
        prefix,
        lines: tokenizeMarkdown(prefix),
      })
    }
  }

  it.each(Object.keys(corpus))("returns the whole-text lines at every prefix of %s", (name) => {
    for (const chunks of [[1], [3], [1, 5, 2, 11]]) streamMatches(corpus[name], chunks)
  })

  it("agrees with the whole-text tokenizer on generated documents", () => {
    const fragments = [
      "- a",
      "- b **x**",
      "* c",
      "1. one",
      "2. two",
      "10. ten",
      "1) p",
      "  - nested",
      "    indented",
      "  cont",
      "lazy",
      "",
      "",
      "Para text",
      "## H",
      "Setext",
      "===",
      "---",
      "> q",
      ">> qq",
      "```",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "<div>",
      "</div>",
      "- [ ] task",
      "-",
      "1.",
      "     five",
      "中文",
      "***",
    ]
    let seed = 11
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % n
    }
    for (let doc = 0; doc < 120; doc++) {
      const src = Array.from(
        { length: 5 + rand(30) },
        () => fragments[rand(fragments.length)]
      ).join("\n")
      streamMatches(src, [1 + rand(3), 1 + rand(7)])
    }
  })

  it("lexes only the last item of a long list and keeps the line objects before it", () => {
    const list = Array.from({ length: 1000 }, (_, i) => `- Output ${i} **snippet** of text.`).join(
      "\n"
    )
    const streamer = new StreamingMarkdownTokenizer()
    const before = streamer.tokenize(list)
    const after = streamer.tokenize(list + "x")
    expect(after).toEqual(tokenizeMarkdown(list + "x"))
    expect(streamer.lexedChars).toBeLessThanOrEqual("- Output 999 **snippet** of text.x".length)
    // Every final item's line is the very object rendered last time.
    expect(after.slice(0, 999).every((line, i) => line === before[i])).toBe(true)
    expect(after[999]).not.toBe(before[999])
  })

  it("lexes only the open block of a long document", () => {
    const doc = Array.from({ length: 200 }, (_, i) =>
      [
        `## Section ${i}`,
        "",
        `Text ${i} with \`code\`.`,
        "",
        "```ts",
        `const x${i} = ${i}`,
        "```",
        "",
      ].join("\n")
    ).join("\n")
    // The document ends with a blank line, so the tail is a block of its own.
    expect(doc.endsWith("```\n")).toBe(true)
    const streamer = new StreamingMarkdownTokenizer()
    const before = streamer.tokenize(doc + "\nTail")
    const after = streamer.tokenize(doc + "\nTail growing")
    expect(after).toEqual(tokenizeMarkdown(doc + "\nTail growing"))
    expect(streamer.lexedChars).toBe("Tail growing".length)
    expect(after.slice(0, -1).every((line, i) => line === before[i])).toBe(true)
  })

  it("lexes whole text only while it holds a definition (A15)", () => {
    const streamer = new StreamingMarkdownTokenizer()
    const quoted = "[doc]\n\n> [doc]: https://example.com"
    expect(streamer.tokenize(quoted)).toEqual(tokenizeMarkdown(quoted))
    expect(streamer.tokenize(quoted + "\n\nmore")).toEqual(tokenizeMarkdown(quoted + "\n\nmore"))
    expect(streamer.lexedChars).toBe((quoted + "\n\nmore").length)
    // A new answer without one is incremental again.
    const plain = "Para one\n\nPara two\n\nTail"
    streamer.tokenize(plain)
    streamer.tokenize(plain + " grows")
    expect(streamer.lexedChars).toBe("Tail grows".length)
  })

  it("closes a fence the tail was holding open", () => {
    const streamer = new StreamingMarkdownTokenizer()
    const open = "Intro\n\n```js\nlet a = 1\n"
    expect(streamer.tokenize(open)).toEqual(tokenizeMarkdown(open))
    const closed = open + "```\n\nafter"
    expect(streamer.tokenize(closed)).toEqual(tokenizeMarkdown(closed))
    const code = streamer.tokenize(closed).filter((line) => line.kind === "code")
    expect(code.at(-1)).toMatchObject({ last: true })
  })

  describe("a long fenced block streaming in (B01)", () => {
    const body = (count: number, from = 0) =>
      Array.from({ length: count }, (_, i) => `const value${from + i} = foo(${from + i})\n`).join(
        ""
      )
    const code = (lines: MdLine[]) => lines.filter((line) => line.kind === "code")

    it("lexes only the open line and keeps the lines of finished highlight windows", () => {
      const fence = "```ts\n" + body(1000)
      const streamer = new StreamingMarkdownTokenizer()
      const before = streamer.tokenize(fence + "x")
      const after = streamer.tokenize(fence + "xy")
      expect(after).toEqual(tokenizeMarkdown(fence + "xy"))
      // The opening line and the last body line, not the 999 lines before it.
      expect(streamer.lexedChars).toBe("```ts\nxy".length)
      const settled = Math.floor(1000 / CODE_HIGHLIGHT_CHUNK) * CODE_HIGHLIGHT_CHUNK
      expect(after.slice(0, settled).every((line, i) => line === before[i])).toBe(true)
      // Only the last window is built again.
      expect(after.slice(settled).some((line, i) => line === before[settled + i])).toBe(false)
    })

    it("keeps the frame width on the first line until a wider line arrives", () => {
      const fence = "```ts\n" + body(400)
      const streamer = new StreamingMarkdownTokenizer()
      const before = streamer.tokenize(fence)
      const same = streamer.tokenize(fence + "short")
      expect(same[0]).toBe(before[0])
      const wide = fence + "short\n" + "w".repeat(80)
      const after = streamer.tokenize(wide)
      expect(after).toEqual(tokenizeMarkdown(wide))
      expect(after[0]).not.toBe(before[0])
      expect(after[0]).toMatchObject({ first: true, width: 80 })
      expect(after[1]).toBe(before[1])
    })

    it("ends the tail before a fence that follows a paragraph directly", () => {
      const lead = "Here is the module:\n```ts\n"
      const streamer = new StreamingMarkdownTokenizer()
      streamer.tokenize(lead + body(300))
      const text = lead + body(300) + "end"
      expect(streamer.tokenize(text)).toEqual(tokenizeMarkdown(text))
      // The opening line, then the body from its last line on: text that ends
      // with a newline has its last complete line last.
      expect(streamer.lexedChars).toBe("```ts\nconst value299 = foo(299)\nend".length)
    })

    it("closes the fence without building its finished lines again", () => {
      const fence = "Intro\n\n```ts\n" + body(300)
      const streamer = new StreamingMarkdownTokenizer()
      const open = streamer.tokenize(fence + "``")
      for (const text of [fence + "```", fence + "```\n", fence + "```\n\nAfter"]) {
        const lines = streamer.tokenize(text)
        expect(lines).toEqual(tokenizeMarkdown(text))
        expect(lines.slice(0, 256).every((line, i) => line === open[i])).toBe(true)
        expect(code(lines).at(-1)).toMatchObject({ text: "const value299 = foo(299)", last: true })
      }
    })

    it("highlights each line with its window and the context before it", () => {
      const lines = code(tokenizeMarkdown("```ts\n" + body(300) + "```"))
      const text = (from: number, to: number) => body(to - from, from).slice(0, -1)
      const window = (start: number, end: number) => ({ start, text: text(start, end) })
      const expected = [
        window(0, CODE_HIGHLIGHT_CHUNK),
        window(CODE_HIGHLIGHT_CHUNK - CODE_HIGHLIGHT_CONTEXT, 2 * CODE_HIGHLIGHT_CHUNK),
        window(2 * CODE_HIGHLIGHT_CHUNK - CODE_HIGHLIGHT_CONTEXT, 300),
      ]
      lines.forEach((line, i) => {
        const { start, text } = expected[Math.floor(i / CODE_HIGHLIGHT_CHUNK)]
        expect(line).toMatchObject({ highlightText: text, highlightIndex: i - start })
      })
      // A block that fits one window is highlighted whole.
      const short = code(tokenizeMarkdown("```ts\na\nb\n```"))
      expect(short.map((line) => line.kind === "code" && line.highlightText)).toEqual([
        "a\nb",
        "a\nb",
      ])
    })

    it("agrees with the whole-text tokenizer across windows, widths and closings", () => {
      const docs = [
        "```ts\n" + body(140) + "/* a comment\nover lines */\n" + body(130, 140) + "```\n\nafter",
        "Lead\n```\n" + body(129) + "  ```\nnot closed: indented by two is a closer\n",
        "- item\n\n```py\n" + body(260) + "~~~\nstill code\n```",
        "  ```js\n  " + body(150).replace(/\n/g, "\n  ") + "```\nx",
        "```\n\n\n" + body(128) + "\n```",
      ]
      for (const doc of docs) for (const chunks of [[97], [13, 211, 7]]) streamMatches(doc, chunks)
    })
  })

  it("starts over when the text is not an extension of the last one", () => {
    const streamer = new StreamingMarkdownTokenizer()
    streamer.tokenize("- a\n- b\n- c\n\nPara\n\nMore")
    expect(streamer.tokenize("# New turn\n\n- x")).toEqual(tokenizeMarkdown("# New turn\n\n- x"))
    expect(streamer.tokenize("- a\n- b")).toEqual(tokenizeMarkdown("- a\n- b"))
    expect(streamer.tokenize("")).toEqual([])
    const same = streamer.tokenize("text")
    expect(streamer.tokenize("text")).toBe(same)
    expect(streamer.lexedChars).toBe(0)
  })
})
