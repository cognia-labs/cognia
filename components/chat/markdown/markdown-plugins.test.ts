import {
  limitUntrustedMarkdownDepth,
  rehypeMarkdownMentions,
  remarkLimitUntrustedDepth,
} from "./markdown-plugins"

type Node = {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: Node[]
}

const root = (...children: Node[]): Node => ({ type: "root", children })

describe("limitUntrustedMarkdownDepth", () => {
  it("preserves ordinary nesting and flattens excessive external nesting to complete literal source", () => {
    const shallow = {
      type: "root",
      children: [
        { type: "element", tagName: "blockquote", children: [{ type: "text", value: "quote" }] },
      ],
    }
    const previous = JSON.stringify(shallow)
    limitUntrustedMarkdownDepth(shallow, "> quote")
    expect(JSON.stringify(shallow)).toBe(previous)
    type Node = { type: string; tagName?: string; value?: string; children?: Node[] }
    let child: Node = { type: "text", value: "deep marker" }
    for (let index = 0; index < 1500; index++) child = { type: "blockquote", children: [child] }
    const tree = { type: "root", children: [child] }
    const source = `${"> ".repeat(1500)}deep marker`
    limitUntrustedMarkdownDepth(tree, source)
    expect(tree.children).toEqual([{ type: "code", lang: "text", value: source }])
  })

  it("reads the source from the file when it runs as a plugin", () => {
    let child: Node = { type: "text", value: "deep" }
    for (let index = 0; index < 100; index++) child = { type: "blockquote", children: [child] }
    const tree = root(child)
    remarkLimitUntrustedDepth()(tree, { toString: () => "the source" })
    expect(tree.children).toEqual([{ type: "code", lang: "text", value: "the source" }])
  })
})

describe("rehypeMarkdownMentions", () => {
  type El = Node & { tagName?: string }
  const text = (value: string): Node => ({ type: "text", value })
  const el = (tagName: string, ...children: Node[]): El => ({
    type: "element",
    tagName,
    properties: {},
    children,
  })
  const mentions = [{ name: "Alice", color: "red" }, { name: "Alice Smith" }, { name: "张三" }]
  const run = (tree: Node) => rehypeMarkdownMentions({ mentions })(tree)
  const chips = (node: Node): Node[] =>
    node.properties?.dataMention ? [node] : (node.children ?? []).flatMap(chips)

  it("wraps each known name in the text, longest first, keeping the text around it", () => {
    const paragraph = el("p", text("hi @alice smith and @Alice."))
    const tree = root(paragraph)
    run(tree)
    const found = chips(tree)
    expect(found.map((chip) => chip.children?.[0].value)).toEqual(["@alice smith", "@Alice"])
    expect(found.map((chip) => chip.properties?.dataMention)).toEqual(["Alice Smith", "Alice"])
    expect(found[1].properties?.style).toBe("color: red")
    expect(found[0].properties).not.toHaveProperty("style")
    expect(paragraph.children?.map((child) => child.value ?? "chip")).toEqual([
      "hi ",
      "chip",
      " and ",
      "chip",
      ".",
    ])
  })

  it("leaves links, code and keys literal, and matches inside emphasis", () => {
    const tree = root(
      el("p", el("a", text("@Alice")), el("code", text("@Alice")), el("strong", text("@Alice")))
    )
    run(tree)
    expect(chips(tree)).toHaveLength(1)
  })

  it("ends a name at a non-letter, so CJK names match and longer words do not", () => {
    const tree = root(el("p", text("@张三 好 @Alicex @张三")))
    run(tree)
    expect(chips(tree).map((chip) => chip.properties?.dataMention)).toEqual(["张三", "张三"])
  })

  it("does nothing without names", () => {
    const tree = root(el("p", text("@Alice")))
    rehypeMarkdownMentions({ mentions: [] })(tree)
    rehypeMarkdownMentions()(tree)
    expect(chips(tree)).toHaveLength(0)
  })
})
