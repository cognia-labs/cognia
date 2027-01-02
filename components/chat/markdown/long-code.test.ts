import rehypeRaw from "rehype-raw"

import {
  LONG_CODE_CHARS,
  rehypeKeepFirstBlankLine,
  rehypeRawLongCode,
  remarkLongCode,
} from "./long-code"

// The Markdown and HTML parsers are stand-ins in Jest, so these tests give the
// steps a parser of their own; `markdown-renderer.heavy.test.ts` compares the
// trees with the real ones.
jest.mock("rehype-raw", () => ({ __esModule: true, default: jest.fn() }))

type Node = { type: string; tagName?: string; value?: string; children?: Node[] } & Record<
  string,
  unknown
>

const long = Array.from({ length: LONG_CODE_CHARS / 5 }, (_, line) => `line ${line} `).join("\n")
const fenced = (code: string) => "```ts\n" + code + "\n```"

describe("remarkLongCode", () => {
  /** A parser that knows paragraphs and column-0 fences, and records what it was given. */
  function parserFor(tree?: (text: string) => Node) {
    const given: string[] = []
    const processor = {
      parser: (text: string, _file: unknown): unknown => {
        given.push(text)
        if (tree) return tree(text)
        const children: Node[] = []
        let offset = 0
        let line = 1
        for (const part of text.split("\n\n")) {
          const body = /^```ts\n([^]*)\n```$/.exec(part)?.[1]
          const lines = part.split("\n")
          children.push({
            type: body === undefined ? "paragraph" : "code",
            value: body ?? part,
            position: {
              start: { line, column: 1, offset },
              end: {
                line: line + lines.length - 1,
                column: lines.at(-1)!.length + 1,
                offset: offset + part.length,
              },
            },
          })
          offset += part.length + 2
          line += lines.length + 1
        }
        return { type: "root", children }
      },
    }
    const full = processor.parser
    remarkLongCode.call(processor)
    return { given, full, parse: (text: string) => processor.parser(text, null) as Node }
  }

  it("gives the parser one line for long code and puts the code and positions back", () => {
    const { given, full, parse } = parserFor()
    const document = `before\n\n${fenced(long)}\n\nbetween\n\n${fenced(`${long}x`)}\n\nafter`
    const tree = parse(document)
    expect(given).toHaveLength(1)
    expect(given[0]!.length).toBeLessThan(60)
    expect(tree).toEqual(full(document, null))
    expect(tree.children!.at(-1)).toMatchObject({
      value: "after",
      position: { start: { line: document.split("\n").length, offset: document.length - 5 } },
    })
  })

  it.each([
    ["short code", fenced("a")],
    ["a fence that is not closed", "```ts\n" + long],
    ["Windows line ends", fenced(long).replaceAll("\n", "\r\n")],
    ["a null character", fenced(`${long}\0`)],
    ["text that holds the stand-in's own character", fenced(`${long}\uFDEF`)],
    ["display math, which looks ahead through code", `\\[ x\n\n${fenced(`${long}\n\\]`)}`],
    ["display math in dollars", `$$\n\n${fenced(long)}`],
  ])("parses %s as written", (_name, document) => {
    const { given, parse } = parserFor()
    parse(document)
    expect(given).toEqual([document])
  })

  it("parses the text as written when the fence was not one code block", () => {
    // Inside an HTML comment a fence is text, and inside a list it may end early.
    const { given, parse } = parserFor((text) => ({
      type: "root",
      children: [{ type: "html", value: text }],
    }))
    const document = `<!--\n${fenced(long)}\n-->`
    expect(parse(document).children![0]!.value).toBe(document)
    expect(given).toHaveLength(2)
    expect(given[1]).toBe(document)
  })

  it("does nothing without a parser", () => {
    expect(() => remarkLongCode.call({})).not.toThrow()
  })
})

describe("rehypeRawLongCode", () => {
  const given: string[] = []
  const block = (value: string): Node => ({
    type: "root",
    children: [
      {
        type: "element",
        tagName: "pre",
        children: [{ type: "element", tagName: "code", children: [{ type: "text", value }] }],
      },
    ],
  })
  const textOf = (tree: Node) => tree.children![0]!.children![0]!.children![0]!.value!

  /** An HTML parser as the real one: a new tree, without the first line feed of a `<pre>`. */
  const htmlParser = (tree: Node): Node => {
    given.push(textOf(tree))
    const copy = structuredClone(tree)
    const text = copy.children![0]!.children![0]!.children![0]!
    text.value = text.value!.replace(/^\n/, "")
    return copy
  }

  beforeEach(() => {
    given.length = 0
    jest.mocked(rehypeRaw as unknown as () => unknown).mockReturnValue(htmlParser)
  })

  const run = (tree: Node) => rehypeRawLongCode.call({})(tree, null) as Node

  it("holds long code back and leaves the tree it was given as it was", () => {
    const tree = block(long)
    const result = run(tree)
    expect(given[0]!.length).toBeLessThan(10)
    expect(textOf(result)).toBe(long)
    expect(result).not.toBe(tree)
    expect(textOf(tree)).toBe(long)
  })

  it("drops the first line feed as the parser does, unless the step before added one", () => {
    expect(textOf(run(block(`\n${long}`)))).toBe(long)
    for (const code of ["\na\n", `\n${long}`, "a\n"]) {
      const tree = block(code)
      rehypeKeepFirstBlankLine()(tree)
      expect(textOf(run(tree))).toBe(code)
    }
  })

  it("passes other code on", () => {
    expect(textOf(run(block("a\n")))).toBe("a\n")
    expect(given).toEqual(["a\n"])
    run(block(`${long}\0`))
    expect(given[1]).toBe(`${long}\0`)
  })

  it("parses the code as written when the HTML around it took the stand-in apart", () => {
    jest
      .mocked(rehypeRaw as unknown as () => unknown)
      .mockReturnValue((tree: Node) =>
        given.push(textOf(tree)) === 1 ? { type: "root", children: [] } : tree
      )
    expect(textOf(run(block(long)))).toBe(long)
    expect(given).toHaveLength(2)
    expect(given[1]).toBe(long)
  })
})
