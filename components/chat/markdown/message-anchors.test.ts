import { Lexer } from "marked"

import {
  anchorKeysFromSource,
  anchorScope,
  createMessageAnchorIndex,
  markdownHeadingSlug,
  rehypeMessageAnchors,
  withMessageAnchors,
  type AnchorNames,
} from "./message-anchors"
import { rehypeInlineLinks } from "./rehype-inline-links"

type Node = {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: Node[]
}

const text = (value: string): Node => ({ type: "text", value })
const el = (tagName: string, properties: Record<string, unknown>, ...children: Node[]): Node => ({
  type: "element",
  tagName,
  properties,
  children,
})
const heading = (value: string, properties = {}) => el("h2", properties, text(value))
const link = (href: string) => el("a", { href }, text("link"))
const root = (...children: Node[]): Node => ({ type: "root", children })
const nodes = (node: Node): Node[] => [node, ...(node.children ?? []).flatMap(nodes)]
const ids = (tree: Node) => nodes(tree).flatMap((node) => node.properties?.id ?? [])
const targets = (tree: Node) =>
  nodes(tree).flatMap((node) => node.properties?.dataMessageAnchor ?? [])

function draw(tree: Node, names?: AnchorNames): Node {
  rehypeMessageAnchors({ scope: "m1", names })(tree)
  return tree
}

describe("markdownHeadingSlug", () => {
  it("keeps letters and numbers in any script and joins words with dashes", () => {
    expect(markdownHeadingSlug("  Hello, World!  ")).toBe("hello-world")
    expect(markdownHeadingSlug("安装 步骤")).toBe("安装-步骤")
    expect(markdownHeadingSlug("a__b  c")).toBe("a-b-c")
  })
})

describe("anchorScope", () => {
  it("keeps what an id takes as it is", () => {
    expect(anchorScope("msg_1-0")).toBe("msg_1-0")
    expect(anchorScope("«r1» a/b#c")).toBe("_r1__a_b_c")
  })
})

describe("rehypeMessageAnchors", () => {
  it("prefixes every id with the message's scope", () => {
    expect(ids(draw(root(heading("Quick Start"), heading("中文渲染"))))).toEqual([
      "m1-quick-start",
      "m1-中文渲染",
    ])
  })

  it("checks a name against the names already given, not against the slugs", () => {
    const tree = draw(root(heading("Setup"), heading("Setup"), heading("Setup-1")))
    expect(ids(tree)).toEqual(["m1-setup", "m1-setup-1", "m1-setup-1-1"])
    expect(ids(draw(root(heading("Setup-1"), heading("Setup"), heading("Setup"))))).toEqual([
      "m1-setup-1",
      "m1-setup",
      "m1-setup-2",
    ])
  })

  it("names a heading by its text, nested or not, and leaves one without letters alone", () => {
    const tree = draw(
      root(el("h1", {}, text("Rich "), el("code", {}, text("Text"))), heading("!!!"), heading("🎉"))
    )
    expect(ids(tree)).toEqual(["m1-rich-text"])
    expect(() => rehypeMessageAnchors({ scope: "m1" })(null)).not.toThrow()
  })

  it("moves the ids an author wrote, and `<a name>`, from the sanitizer's prefix to the scope", () => {
    const tree = draw(
      root(
        heading("Custom", { id: "user-content-Own" }),
        el("a", { name: "user-content-here" }),
        el("p", { id: "user-content-Own" }),
        heading("Own")
      )
    )
    expect(ids(tree)).toEqual(["m1-Own", "m1-here", "m1-Own-1", "m1-own"])
    expect(nodes(tree).some((node) => "name" in (node.properties ?? {}))).toBe(false)
  })

  it("points the links of the message at the elements that got the names", () => {
    const tree = draw(
      root(
        link("#setup"),
        link("#setup-1"),
        link("#%E5%AE%89%E8%A3%85"),
        link("#Setup"),
        link("#user-content-setup"),
        link("#missing"),
        link("#%"),
        link("https://example.com/#setup"),
        link("#"),
        heading("Setup"),
        heading("Setup"),
        heading("安装")
      )
    )
    expect(targets(tree)).toEqual([
      "m1-setup",
      "m1-setup-1",
      "m1-安装",
      "m1-setup",
      "m1-setup",
      "m1-missing",
      "m1-%",
    ])
    const hrefs = nodes(tree).flatMap((node) => node.properties?.href ?? [])
    expect(hrefs.slice(0, 3)).toEqual(["#m1-setup", "#m1-setup-1", `#m1-${encodeURI("安装")}`])
    expect(hrefs.slice(-2)).toEqual(["https://example.com/#setup", "#"])
  })

  it("joins both directions of a footnote, and a heading cannot take its name", () => {
    // What `mdast-util-to-hast` makes with this module's options, sanitized.
    const reference = el("a", {
      href: "#footnote_fn-1",
      id: "user-content-footnote_fnref-1",
      dataFootnoteRef: "",
      ariaDescribedBy: ["user-content-footnote-label"],
    })
    const back = el("a", { href: "#footnote_fnref-1", dataFootnoteBackref: "" })
    const note = el("li", { id: "user-content-footnote_fn-1" }, back)
    const label = heading("Footnotes", { id: "user-content-footnote-label" })
    const tree = draw(
      root(
        heading("Footnote label"),
        heading("footnote_fn-1"),
        reference,
        el("section", { dataFootnotes: "" }, label, note)
      )
    )
    expect(new Set(ids(tree)).size).toBe(ids(tree).length)
    expect(reference.properties?.dataMessageAnchor).toBe(note.properties?.id)
    expect(back.properties?.dataMessageAnchor).toBe(reference.properties?.id)
    expect(reference.properties?.ariaDescribedBy).toEqual([label.properties?.id])
    expect(ids(tree)).toContain("m1-footnote-label")
  })

  it("takes the names the message assigned, by position or, when the lists differ, by key", () => {
    const names: AnchorNames = [
      ["setup", "setup-3"],
      ["usage", "usage"],
    ]
    expect(ids(draw(root(heading("Setup"), heading("Usage")), names))).toEqual([
      "m1-setup-3",
      "m1-usage",
    ])
    // The source read as `a-b`, the tree as `a`: the position settles it.
    expect(ids(draw(root(heading("a")), [["a-b", "a-b"]]))).toEqual(["m1-a-b"])
    // A heading the source pass did not see gets no id rather than a wrong one.
    expect(ids(draw(root(heading("Other"), heading("Setup"), heading("Usage")), names))).toEqual([
      "m1-setup-3",
      "m1-usage",
    ])
  })
})

describe("withMessageAnchors", () => {
  const before = () => undefined
  const after = () => undefined

  it("stands after the sanitizer and the in-app links, before KaTeX, once", () => {
    const first = withMessageAnchors([before, rehypeInlineLinks, after], { scope: "m1" })
    expect(first).toEqual([
      before,
      rehypeInlineLinks,
      [rehypeMessageAnchors, { scope: "m1" }],
      after,
    ])
    const names: AnchorNames = [["a", "a-1"]]
    expect(withMessageAnchors(first, { scope: "m1", names })).toEqual([
      before,
      rehypeInlineLinks,
      [rehypeMessageAnchors, { scope: "m1", names }],
      after,
    ])
  })

  it("goes last in a list without the in-app links", () => {
    expect(withMessageAnchors([before], { scope: "m1" })).toEqual([
      before,
      [rehypeMessageAnchors, { scope: "m1" }],
    ])
  })
})

describe("anchorKeysFromSource", () => {
  it("reads headings the way the rendered text yields them", () => {
    const source = [
      "# Hi *there* `x&amp;` <b>y</b> &amp; &mdash; \\* $m$ ![alt](http://i)",
      "",
      "> ## Quoted",
      "",
      "- item",
      "",
      "  ### In a list",
      "",
      "Hard  ",
      "line",
      "===",
      "",
      "```",
      "# not a heading",
      "```",
    ].join("\n")
    expect(anchorKeysFromSource(source)).toEqual([
      markdownHeadingSlug("Hi there x&amp; y m"),
      "quoted",
      "in-a-list",
      "hard-line",
    ])
  })

  it("reads the anchors written as HTML, in document order", () => {
    const source = [
      '<h2 id="own">Own</h2>',
      "",
      '## <a name="old"></a>Title',
      "",
      "<h3>Raw <em>one</em> &amp; two</h3>",
      "",
      '<!-- <p id="hidden"> -->',
      "",
      "text <i id=cell title='id=\"no\"'>q</i>",
      "",
      '| <b id="head">a</b> |',
      "|---|",
      "| <b id='body'>b</b> |",
    ].join("\n")
    expect(anchorKeysFromSource(source)).toEqual([
      "own",
      "title",
      "old",
      "raw-one-two",
      "cell",
      "head",
      "body",
    ])
  })

  it("tells a source that cannot hold an anchor without lexing it", () => {
    const lex = jest.spyOn(Lexer.prototype, "lex")
    expect(anchorKeysFromSource("plain # text\n\n- a list")).toBeNull()
    expect(lex).not.toHaveBeenCalled()
    expect(anchorKeysFromSource("## 🎉")).toEqual([])
    lex.mockRestore()
  })
})

describe("createMessageAnchorIndex", () => {
  const names = (index: ReturnType<typeof createMessageAnchorIndex>, count: number) =>
    Array.from({ length: count }, (_, tree) => index.namesOf(tree)?.map(([, name]) => name) ?? null)

  it("names every tree as one document would", () => {
    const index = createMessageAnchorIndex()
    index.update(["## Setup\n", "text\n", "## Setup\n\n## Setup-1\n", "## Setup\n"])
    expect(names(index, 4)).toEqual([["setup"], null, ["setup-1", "setup-1-1"], ["setup-2"]])
    expect(index.treeOf("setup-1-1")).toBe(2)
    expect(index.treeOf("nowhere")).toBe(-1)
  })

  it("keeps the array of a tree whose names are the same while the reply grows", () => {
    const index = createMessageAnchorIndex()
    index.update(["## Setup\n", "## Se"])
    const [first, tail] = [index.namesOf(0), index.namesOf(1)]
    expect(index.update(["## Setup\n", "## Setup"])).toBe(false)
    expect(index.namesOf(0)).toBe(first)
    expect(index.namesOf(1)).not.toBe(tail)
    expect(names(index, 2)).toEqual([["setup"], ["setup-1"]])
  })

  it("starts over when an earlier tree changes, and says so", () => {
    const index = createMessageAnchorIndex()
    index.update(["## [Setup][a]\n", "## Setup\n", "tail"])
    expect(names(index, 3)).toEqual([["setupa"], ["setup"], null])
    expect(index.update(["[a]: http://a\n\n## [Setup][a]\n", "## Setup\n", "[a]: http://a"])).toBe(
      true
    )
    expect(names(index, 3)).toEqual([["setup"], ["setup-1"], null])
    index.update(["## Other\n"])
    expect(names(index, 2)).toEqual([["other"], null])
  })

  it.each([
    ["every heading the same", () => "## Setup\n\n"],
    ["names that collide with numbered ones", (at: number) => `## Setup-${at % 7}\n\n`],
  ])("does work in proportion to the headings of a streaming reply: %s", (_, headingAt) => {
    const work = (count: number) => {
      const sources = Array.from({ length: count }, (_entry, at) => headingAt(at))
      const index = createMessageAnchorIndex()
      const spies = [
        jest.spyOn(Lexer.prototype, "lex"),
        jest.spyOn(Map.prototype, "get"),
        jest.spyOn(Map.prototype, "set"),
      ]
      for (let drawn = 1; drawn <= count; drawn++) index.update(sources.slice(0, drawn))
      const calls = spies.map((spy) => spy.mock.calls.length)
      spies.forEach((spy) => spy.mockRestore())
      // Each heading is read and named as the tail, then once more when it settles.
      expect(calls[0]).toBe(2 * count - 1)
      return calls[1] + calls[2]
    }
    // Four times the headings: about four times the lookups, not sixteen.
    expect(work(1024) / work(256)).toBeLessThan(5)
  })
})
