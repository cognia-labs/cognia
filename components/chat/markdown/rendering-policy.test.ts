import rehypeRaw from "rehype-raw"

import { registerInlineLinkKind } from "@/lib/chat/inline-links"
import { rehypeKeepFirstBlankLine } from "./long-code"
import { rehypeInlineLinks } from "./rehype-inline-links"
import {
  documentAssetUrlTransform,
  isDocumentRelativeUrl,
  chatMarkdownSanitizeSchema,
  chatMarkdownUrlTransform,
  untrustedMarkdownUrlTransform,
  chatStreamdownRehypePlugins,
} from "./rendering-policy"

describe("shared Markdown rendering policy", () => {
  it("allows only the extra URL forms used by rich chat content", () => {
    expect(chatMarkdownUrlTransform("tel:+12025550123", "href")).toBe("tel:+12025550123")
    expect(chatMarkdownUrlTransform("file:///repo/README.md", "href")).toBe(
      "file:///repo/README.md"
    )
    expect(chatMarkdownUrlTransform("data:image/png;base64,AA==", "src")).toBe(
      "data:image/png;base64,AA=="
    )
    expect(chatMarkdownUrlTransform("data:text/html;base64,AA==", "src")).toBe("")
    expect(chatMarkdownUrlTransform("javascript:alert(1)", "href")).toBe("")
  })

  it("shares list, table, and protocol allowances with Streamdown", () => {
    expect(chatMarkdownSanitizeSchema.attributes?.ol).toContain("start")
    expect(chatMarkdownSanitizeSchema.attributes?.th).toEqual(
      expect.arrayContaining(["align", "rowSpan", "colSpan"])
    )
    expect(chatMarkdownSanitizeSchema.protocols?.href).toEqual(
      expect.arrayContaining(["tel", "file"])
    )
    // Streamdown looks for `rehype-raw` itself; without it, HTML is drawn as text.
    expect(chatStreamdownRehypePlugins.slice(0, 2)).toEqual([rehypeKeepFirstBlankLine, rehypeRaw])
    expect(chatStreamdownRehypePlugins).toHaveLength(4)
    // In-app references are linked after sanitization, never before it.
    expect(chatStreamdownRehypePlugins.at(-1)).toBe(rehypeInlineLinks)
  })

  it("keeps inline highlight, underline and abbreviation markup", () => {
    expect(chatMarkdownSanitizeSchema.tagNames).toEqual(
      expect.arrayContaining(["mark", "u", "abbr"])
    )
    expect(chatMarkdownSanitizeSchema.attributes?.abbr).toContain("title")
  })
})

describe("untrustedMarkdownUrlTransform", () => {
  it.each([
    ["https://x.test/a", "href", "https://x.test/a"],
    ["http://x.test/a.png", "src", "http://x.test/a.png"],
    ["mailto:a@b.test", "href", "mailto:a@b.test"],
    ["data:image/png;base64,AA", "src", "data:image/png;base64,AA"],
    ["data:image/png;base64,AA", "href", ""],
    ["file:///etc/passwd", "href", ""],
    ["tel:+1", "href", ""],
    ["javascript:alert(1)", "href", ""],
    ["src/secret.ts", "href", ""],
    ["/settings", "href", ""],
  ])("%s as %s → %s", (url, key, expected) => {
    expect(untrustedMarkdownUrlTransform(url, key)).toBe(expected)
  })
})

describe("untrustedMarkdownUrlTransform and in-app references", () => {
  let dispose: () => void
  beforeEach(() => {
    dispose = registerInlineLinkKind({
      id: "issue",
      pattern: /x/g,
      matches: () => true,
      href: (text) => `/issues?identifier=${text}`,
      parseHref: (href) => /^\/issues\?identifier=([A-Z]+-\d+)$/.exec(href)?.[1],
      accepts: () => true,
    })
  })
  afterEach(() => dispose())

  it("keeps a registered reference's address as a link, never as an image", () => {
    expect(untrustedMarkdownUrlTransform("/issues?identifier=MERC-12", "href")).toBe(
      "/issues?identifier=MERC-12"
    )
    expect(untrustedMarkdownUrlTransform("/issues?identifier=MERC-12", "src")).toBe("")
  })

  it("still drops any other relative target", () => {
    expect(untrustedMarkdownUrlTransform("/issues?id=iss_1", "href")).toBe("")
    expect(untrustedMarkdownUrlTransform("/issues?identifier=MERC-12&x=1", "href")).toBe("")
  })
})

describe("documentAssetUrlTransform", () => {
  const resolveHref = jest.fn((href: string) =>
    href.startsWith("drop") ? null : `https://github.com/acme/tool/blob/HEAD/${href}`
  )
  const transform = documentAssetUrlTransform(untrustedMarkdownUrlTransform, resolveHref)

  beforeEach(() => resolveHref.mockClear())

  it("passes media sources through as written for the document's own renderer", () => {
    expect(transform("./docs/flow.png", "src")).toBe("./docs/flow.png")
    expect(transform("javascript:alert(1)", "src")).toBe("javascript:alert(1)")
    expect(resolveHref).not.toHaveBeenCalled()
  })

  it("resolves relative links, then applies the base policy to the result", () => {
    expect(transform("docs/guide.md", "href")).toBe(
      "https://github.com/acme/tool/blob/HEAD/docs/guide.md"
    )
    expect(transform("drop/me.md", "href")).toBe("")
    expect(resolveHref).toHaveBeenCalledTimes(2)
  })

  it("leaves absolute and fragment links to the base policy", () => {
    expect(transform("https://x.dev", "href")).toBe("https://x.dev")
    expect(transform("javascript:alert(1)", "href")).toBe("")
    expect(transform("#top", "href")).toBe("")
    expect(resolveHref).not.toHaveBeenCalled()
  })

  it("without resolveHref, relative links meet the base policy unchanged", () => {
    const plain = documentAssetUrlTransform(untrustedMarkdownUrlTransform, undefined)
    expect(plain("docs/guide.md", "href")).toBe("")
  })
})

describe("isDocumentRelativeUrl", () => {
  it.each([
    ["docs/a.md", true],
    ["./a.png", true],
    ["#x", false],
    ["/a", false],
    ["https://a", false],
    ["mailto:a@b", false],
    ["", false],
  ])("%s → %s", (url, expected) => {
    expect(isDocumentRelativeUrl(url)).toBe(expected)
  })
})
