import {
  createIncrementalMarkdownBlockParser,
  createMarkdownReferenceLinker,
  splitMarkdownBlocks,
} from "./incremental-markdown-blocks"

const parseMarkdownIntoBlocks = (markdown: string): string[] =>
  markdown.split(/(\n\n+)/).filter((block) => block.length > 0)

describe("createIncrementalMarkdownBlockParser", () => {
  it("reuses an unchanged parse and handles empty input", () => {
    const parse = jest.fn(parseMarkdownIntoBlocks)
    const incremental = createIncrementalMarkdownBlockParser(parse)
    const first = incremental("")
    expect(incremental("")).toBe(first)
    expect(parse).toHaveBeenCalledTimes(1)
    expect(incremental("text")).toEqual(["text"])
  })

  it("falls back when a parser normalizes the source, including on a later tail", () => {
    const parse = jest.fn((text: string) => parseMarkdownIntoBlocks(text.replace(/\r/g, "")))
    const incremental = createIncrementalMarkdownBlockParser(parse)
    for (const text of ["a\n\nb", "a\n\nb\r", "a\n\nb\r\nc", "replacement\r\nx"]) {
      expect(incremental(text)).toEqual(parse(text))
    }
    expect(parse).toHaveBeenCalledWith("a\n\nb\r")
  })
  it("matches a full parse while content grows across Markdown boundaries", () => {
    const incremental = createIncrementalMarkdownBlockParser(parseMarkdownIntoBlocks)
    const revisions = [
      "Paragraph",
      "Paragraph one.\n\n",
      "Paragraph one.\n\n```ts\nconst value = 1",
      "Paragraph one.\n\n```ts\nconst value = 1\n```\n\nFinal **bold",
      "Paragraph one.\n\n```ts\nconst value = 1\n```\n\nFinal **bold** text.",
    ]

    for (const markdown of revisions) {
      expect(incremental(markdown)).toEqual(parseMarkdownIntoBlocks(markdown))
    }
  })

  it("reparses only the unstable tail for append-only streaming updates", () => {
    const parse = jest.fn(parseMarkdownIntoBlocks)
    const incremental = createIncrementalMarkdownBlockParser(parse)
    const initial = `${"stable paragraph\n\n".repeat(1_000)}active`

    incremental(initial)
    parse.mockClear()
    const next = `${initial} tail`
    expect(incremental(next)).toEqual(parseMarkdownIntoBlocks(next))

    expect(parse).toHaveBeenCalledTimes(1)
    expect((parse.mock.calls[0]?.[0] ?? "").length).toBeLessThan(100)
  })

  // Streamdown remends before it parses: the closers it appends to an open tail
  // are not a prefix of the next frame's text.
  it("keeps settled blocks when only the remended tail differs from the last frame", () => {
    const parse = jest.fn(parseMarkdownIntoBlocks)
    const incremental = createIncrementalMarkdownBlockParser(parse)
    const settled = "stable paragraph\n\n".repeat(1_000)
    const first = incremental(`${settled}Final **bold**`)
    parse.mockClear()

    const next = `${settled}Final **bold te**`
    const blocks = incremental(next)

    expect(blocks).toEqual(parseMarkdownIntoBlocks(next))
    expect(parse).toHaveBeenCalledTimes(1)
    expect(parse).toHaveBeenCalledWith("Final **bold te**")
    // The settled blocks are the very strings of the previous frame.
    expect(blocks[0]).toBe(first[0])
  })

  it("reparses in full when text before the last block changed", () => {
    const parse = jest.fn(parseMarkdownIntoBlocks)
    const incremental = createIncrementalMarkdownBlockParser(parse)
    incremental("first paragraph\n\nsecond")
    parse.mockClear()

    const edited = "first paragraph!\n\nsecond more"
    expect(incremental(edited)).toEqual(parseMarkdownIntoBlocks(edited))
    expect(parse).toHaveBeenCalledWith(edited)
  })

  it("falls back to a full parse when content is replaced or truncated", () => {
    const parse = jest.fn(parseMarkdownIntoBlocks)
    const incremental = createIncrementalMarkdownBlockParser(parse)
    incremental("first paragraph\n\nsecond")
    parse.mockClear()

    expect(incremental("replacement")).toEqual(parseMarkdownIntoBlocks("replacement"))
    expect(parse).toHaveBeenCalledWith("replacement")
  })
})

// Blank-line splitting, as the `streamdown` stand-in does, with lists kept
// whole. The real splitter runs in `markdown-renderer.heavy.test.ts`.
const splitOnBlankLines = (markdown: string): string[] =>
  markdown.split(/(?<=\n\n)(?!\n)/).filter((block) => block.length > 0)

describe("splitMarkdownBlocks", () => {
  const split = (markdown: string) => splitMarkdownBlocks(markdown, splitOnBlankLines)

  it("masks what makes the splitter give up, and hands back the source", () => {
    const parse = jest.fn(splitOnBlankLines)
    const markdown = "a [^1] $$b$$\r\n\r\n[^1]: note\r\n\r\n[x]: http://x\r"
    expect(splitMarkdownBlocks(markdown, parse)).toEqual([markdown])
    const [masked] = parse.mock.calls[0]
    expect(masked).toHaveLength(markdown.length)
    expect(masked).not.toMatch(/\[\^|\]:|\$\$|\r/)
  })

  it("keeps display math in one block, however its lines look", () => {
    const math = "\\[\na\n\n+ b\n\n- c\n\\]\n\n"
    expect(split(`one\n\n${math}two\n\n$$x$$\n\nthree`)).toEqual([
      "one\n\n",
      math,
      "two\n\n",
      "$$x$$\n\n",
      "three",
    ])
    expect(split("one\n\n$$\na\n\n- b\n\nc")).toEqual(["one\n\n", "$$\na\n\n- b\n\nc"])
  })

  it("keeps a marker still being typed with the list it will continue", () => {
    for (const marker of ["2", "2.", "2. ", "-"]) {
      expect(split(`text\n\n1. one\n\n${marker}`)).toEqual(["text\n\n", `1. one\n\n${marker}`])
    }
    expect(split("1. one\n\n2 apples")).toEqual(["1. one\n\n", "2 apples"])
    expect(split("text\n\n2")).toEqual(["text\n\n", "2"])
  })

  it("falls back to one block when a splitter changes the length", () => {
    expect(splitMarkdownBlocks("a\n\nb", () => ["a"])).toEqual(["a\n\nb"])
    expect(splitMarkdownBlocks("", () => [])).toEqual([])
  })
})

describe("createMarkdownReferenceLinker", () => {
  const source = [
    "See [the guide][Guide] and [a  b].\n\n",
    "plain\n\n",
    "`[guide]` in a\n\n",
    "    [guide] code\n\n",
  ]
  const definition = '[guide]: https://example.com/guide "T"'

  it("leaves blocks alone until a definition arrives, then prefixes the ones that use it", () => {
    const link = createMarkdownReferenceLinker()
    expect(link(source)).toEqual({ contents: source, footnotes: -1 })

    const { contents } = link([...source, `${definition}\n\n[a b]: http://ab`])
    expect(contents[0]).toBe(`${definition}\n[a b]: http://ab\n\n${source[0]}`)
    expect(contents[1]).toBe(source[1])
    // An indented code block is literal: a definition before it would change it.
    expect(contents[3]).toBe(source[3])
    expect(contents[4]).toBe(`${definition}\n\n[a b]: http://ab`)
  })

  it("lets the first definition of a label win, as in one document", () => {
    const link = createMarkdownReferenceLinker()
    const { contents } = link([
      `${definition}\n\n`,
      "[x][guide]\n\n",
      "[guide]: http://later\n\n[y][guide]",
    ])
    expect(contents[1]).toBe(`${definition}\n\n[x][guide]\n\n`)
    expect(contents[2]).toBe(`${definition}\n\n[guide]: http://later\n\n[y][guide]`)
  })

  it("finds definitions inside quotes and lists, and after CRLF", () => {
    const link = createMarkdownReferenceLinker()
    const { contents } = link([
      "[a] [b] [c]",
      "> [a]: http://a\n\n",
      "- [b]: http://b\n\n",
      "[c]: http://c\r\n",
    ])
    expect(contents[0]).toBe("[a]: http://a\n[b]: http://b\n[c]: http://c\n\n[a] [b] [c]")
  })

  it("gathers footnotes into one tree from the first mark on, with outside definitions", () => {
    const link = createMarkdownReferenceLinker()
    const blocks = ["intro [^9]\n\n", "a claim[^1] and [x][guide]\n\n", "more\n\n"]
    expect(link(blocks).footnotes).toBe(-1)
    const before = [`${definition}\n\n`, ...blocks]
    expect(link([...before, "[^1]: http://source"])).toEqual({
      contents: [
        `${definition}\n\n`,
        "intro [^9]\n\n",
        `${definition}\n\na claim[^1] and [x][guide]\n\nmore\n\n[^1]: http://source`,
      ],
      footnotes: 2,
    })
  })

  it("does not read a footnote inside a code fence", () => {
    const link = createMarkdownReferenceLinker()
    const blocks = ["a[^1]\n\n", "```\n[^1]: no\n[x]: no\n```"]
    expect(link(blocks)).toEqual({ contents: blocks, footnotes: -1 })
  })

  it("keeps the strings of blocks nothing changed for", () => {
    const link = createMarkdownReferenceLinker()
    const first = link([...source, definition])
    const next = link([...source, definition, "\n\ntail"])
    expect(next.contents.slice(0, 5)).toEqual(first.contents)
    const again = [...source, definition]
    expect(link(again)).toBe(link(again))
  })
})
