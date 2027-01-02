import rehypeRaw from "rehype-raw"
import { resolveInlineLinkHref } from "@/lib/chat/inline-links"
import { rehypeKeepFirstBlankLine } from "./long-code"
import { rehypeInlineLinks } from "./rehype-inline-links"
import rehypeSanitize, { defaultSchema } from "rehype-sanitize"
import type { Options as RehypeSanitizeOptions } from "rehype-sanitize"
import type { StreamdownProps } from "streamdown"

/** Shared safe HTML and URL policy for finalized, streaming, and reasoning Markdown. */
export const chatMarkdownSanitizeSchema: RehypeSanitizeOptions = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    "div",
    "span",
    "summary",
    "details",
    "figure",
    "figcaption",
    "sup",
    "sub",
    // Inline emphasis the default allow-list omits. typeset already styles
    // all three; without them a model's `<mark>` highlight, `<u>` or
    // `<abbr title>` was stripped to bare text.
    "mark",
    "u",
    "abbr",
    "math",
    "annotation",
    "semantics",
    "mrow",
    "mi",
    "mo",
    "mn",
    "ms",
    "mtext",
    "mspace",
    "msqrt",
    "mroot",
    "mfrac",
    "msub",
    "msup",
    "msubsup",
    "munder",
    "mover",
    "munderover",
    "mtable",
    "mtr",
    "mtd",
    "menclose",
    "maction",
    "mpadded",
    "mphantom",
    "mglyph",
    "mlabeledtr",
    "mmultiscripts",
    "mprescripts",
    "none",
    "maligngroup",
    "malignmark",
  ],
  attributes: {
    ...(defaultSchema.attributes ?? {}),
    "*": [...(defaultSchema.attributes?.["*"] ?? []), "className", "class", "aria-hidden"],
    div: [...(defaultSchema.attributes?.div ?? []), "className", "class", "style"],
    span: [...(defaultSchema.attributes?.span ?? []), "className", "class", "style"],
    a: [...(defaultSchema.attributes?.a ?? []), "className", "class"],
    img: [...(defaultSchema.attributes?.img ?? []), "className", "class", "loading"],
    ol: [...(defaultSchema.attributes?.ol ?? []), "start"],
    abbr: [...(defaultSchema.attributes?.abbr ?? []), "title"],
    th: [
      ...(defaultSchema.attributes?.th ?? []),
      "align",
      "className",
      "class",
      "rowSpan",
      "colSpan",
    ],
    td: [
      ...(defaultSchema.attributes?.td ?? []),
      "align",
      "className",
      "class",
      "rowSpan",
      "colSpan",
    ],
    math: ["xmlns", "display"],
    annotation: ["encoding"],
    mrow: ["displaystyle"],
    mtable: ["columnalign", "columnspacing", "rowspacing"],
    mtd: ["columnalign"],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https", "mailto", "tel", "file"],
    src: ["http", "https", "data"],
  },
}

export function chatMarkdownUrlTransform(url: string, key?: string): string {
  if (/^data:image\//i.test(url)) return key === "src" || key === undefined ? url : ""
  const colon = url.indexOf(":")
  if (colon === -1) return url
  const protocol = url.slice(0, colon).toLowerCase()
  if (["http", "https", "irc", "ircs", "mailto", "xmpp"].includes(protocol)) return url
  if (["file", "tel"].includes(protocol)) return key === "href" || key === undefined ? url : ""
  return ""
}

/**
 * URL policy for Markdown a third party wrote (an inbound IM message or card):
 * web and mail links only, and inline images only from the web or a data URL.
 * Relative, `file:` and `tel:` targets are dropped: the chat resolves those
 * against the user's project or OS, which a sender must not be able to steer.
 * A registered in-app reference (`lib/chat/inline-links.ts`) is the exception.
 */
export function untrustedMarkdownUrlTransform(url: string, key?: string): string {
  if (/^data:image\//i.test(url)) return key === "src" ? url : ""
  // The one relative target allowed: a registered in-app reference, which
  // names an object by its printable id and nothing else.
  if (resolveInlineLinkHref(url)) return key === "src" ? "" : url
  const colon = url.indexOf(":")
  if (colon === -1) return ""
  const protocol = url.slice(0, colon).toLowerCase()
  if (protocol === "http" || protocol === "https") return url
  if (protocol === "mailto") return key === "src" ? "" : url
  return ""
}

/** No scheme and no leading `/`, `//` or `#`: a target relative to the document. */
export function isDocumentRelativeUrl(url: string): boolean {
  if (url === "" || url.startsWith("#") || url.startsWith("/")) return false
  return !/^[a-z][a-z0-9+.-]*:/i.test(url)
}

type MarkdownUrlTransform = (url: string, key: string, node: never) => string | null | undefined

/**
 * The URL policy for a document that ships with its own files (a plugin
 * README, see `MarkdownDocumentAssets`): media sources pass through as
 * written, because the document's own media renderer reads and validates
 * them; relative links go through `resolveHref` first, then through `base` like
 * any other link; everything else is `base`.
 */
export function documentAssetUrlTransform<T extends MarkdownUrlTransform>(
  base: T,
  resolveHref: ((href: string) => string | null) | undefined
): T {
  const transform = (url: string, key: string, node: never) => {
    if (key === "src") return url
    if (key === "href" && resolveHref && isDocumentRelativeUrl(url)) {
      const resolved = resolveHref(url)
      return resolved === null ? "" : base(resolved, key, node)
    }
    return base(url, key, node)
  }
  return transform as T
}

/**
 * Streamdown raw parsing with the finalized renderer's safe allow-list. In-app
 * references are linked after sanitization, so their marks survive it.
 */
export const chatStreamdownRehypePlugins: NonNullable<StreamdownProps["rehypePlugins"]> = [
  rehypeKeepFirstBlankLine,
  rehypeRaw,
  [rehypeSanitize, chatMarkdownSanitizeSchema],
  rehypeInlineLinks,
]
