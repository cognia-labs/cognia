/**
 * @jest-environment node
 */
import { atStartsReference, extractFileRefs, extractFileRefSpans, classifyRef } from "./classify"

describe("extractFileRefs", () => {
  it("decodes escaped quotes without losing path separators", () => {
    expect(extractFileRefs(String.raw`@"a \"b\"/c.pdf"`)).toEqual(['a "b"/c.pdf'])
  })
  it("does not interpret email addresses or internal identifiers as attachment refs", () => {
    expect(
      extractFileRefs("alice@example.com member@company.org value@module.ts @decorator @bob")
    ).toEqual([])
  })

  it("accepts an @ glued to CJK text, which no address or identifier is spelled with", () => {
    expect(extractFileRefs("请看@src/a.ts里的代码")).toEqual(["src/a.ts"])
    expect(extractFileRefs("看@a.ts和@b.ts")).toEqual(["a.ts", "b.ts"])
    expect(extractFileRefs("@文档/报告.md")).toEqual(["文档/报告.md"])
    expect(extractFileRefs("@node_modules/@types/node/index.d.ts")).toEqual([
      "node_modules/@types/node/index.d.ts",
    ])
    expect(extractFileRefs("ファイル@notes.md を読んで")).toEqual(["notes.md"])
    expect(extractFileRefs("파일@data.csv 확인")).toEqual(["data.csv"])
    // A surrogate-pair Han character (extension B) counts as one code point.
    expect(extractFileRefs("𠀀@a.png")).toEqual(["a.png"])
    expect(extractFileRefSpans('看@"my file.txt"')).toEqual([
      { ref: "my file.txt", start: 1, end: 15 },
    ])
    // Latin, digits and address punctuation still embed the @.
    expect(extractFileRefs("用户user@example.com 和 v1@a.ts")).toEqual([])
  })

  it("decides the @ boundary from the code point before it", () => {
    expect(atStartsReference("@a", 0)).toBe(true)
    expect(atStartsReference("x @a", 2)).toBe(true)
    expect(atStartsReference("中@a", 1)).toBe(true)
    expect(atStartsReference("，@a", 1)).toBe(true)
    expect(atStartsReference("é@a", 1)).toBe(false)
    expect(atStartsReference("_@a", 1)).toBe(false)
  })

  it("returns exact spans across quoted padding, punctuation, Windows paths, and newlines", () => {
    const text = '( @"  a file.txt  " )\n[@C:\\tmp\\b.md], alice@example.com'
    const spans = extractFileRefSpans(text)
    expect(spans.map(({ ref }) => ref)).toEqual(["  a file.txt  ", "C:\\tmp\\b.md"])
    expect(spans.map(({ start, end }) => text.slice(start, end))).toEqual([
      '@"  a file.txt  "',
      "@C:\\tmp\\b.md",
    ])
  })

  it("extracts @-prefixed file refs, excluding trailing sentence punctuation", () => {
    expect(extractFileRefs("see @a.png and @./docs/spec.pdf.")).toEqual([
      "a.png",
      "./docs/spec.pdf",
    ])
  })

  it("ignores bare @mentions without an extension and @skill:/@agent: tokens", () => {
    expect(extractFileRefs("hi @bob @skill:foo @agent:bar")).toEqual([])
  })

  it("keeps Windows-style paths and comma-trailed refs", () => {
    expect(extractFileRefs("open @C:\\tmp\\a.docx, then @b.md")).toEqual([
      "C:\\tmp\\a.docx",
      "b.md",
    ])
  })

  describe("the quoted form", () => {
    it("accepts a path containing spaces, which the bare form cannot express", () => {
      expect(extractFileRefs('read @"Screen Shot 2026-01-01 at 10.14.32.png"')).toEqual([
        "Screen Shot 2026-01-01 at 10.14.32.png",
      ])
    })

    it("needs no extension heuristic, since the quotes delimit it", () => {
      expect(extractFileRefs('open @"/repo/Makefile"')).toEqual(["/repo/Makefile"])
    })

    it("mixes with bare refs in one prompt, in source order", () => {
      expect(extractFileRefs('@a.png then @"my notes.md" then @b.txt')).toEqual([
        "a.png",
        "my notes.md",
        "b.txt",
      ])
    })

    it("still drops @skill:/@agent: tokens when they are quoted", () => {
      expect(extractFileRefs('@"skill:foo" @"agent:bar"')).toEqual([])
    })

    it("preserves edge spaces in delimited paths without aliasing names", () => {
      expect(extractFileRefs('@"  spaced.md  "')).toEqual(["  spaced.md  "])
    })

    it("ignores an empty, whitespace-only or unterminated quote", () => {
      expect(extractFileRefs('@"" and @"   " and @"unterminated.md')).toEqual([])
    })

    it("does not match a quoted ref spanning a newline", () => {
      expect(extractFileRefs('@"a\nb.md"')).toEqual([])
    })

    it("does not let a bare ref swallow a following quote", () => {
      // Without `"` excluded from the bare character class, `@a.png"x.md"`
      // would match one bogus ref spanning the quote.
      expect(extractFileRefs('@a.png"b.md"')).toEqual(["a.png"])
    })
  })
})

describe("classifyRef", () => {
  it.each<[string, ReturnType<typeof classifyRef>]>([
    ["shot.PNG", "image"],
    ["a.jpeg", "image"],
    ["report.pdf", "pdf"],
    ["notes.md", "text"],
    ["main.ts", "text"],
    ["data.csv", "text"],
    ["deck.pptx", "rich"],
    ["sheet.xlsx", "rich"],
    ["page.html", "rich"],
    ["archive.zip", "unknown"],
  ])("classifies %s as %s", (ref, kind) => {
    expect(classifyRef(ref)).toBe(kind)
  })
})
