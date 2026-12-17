/**
 * HTML Parser - Extract text and structure from HTML content
 * Uses cheerio for parsing
 */

import type { CheerioAPI } from "cheerio"
import { htmlTable, htmlTables, tableToMarkdown } from "../document-tables"
import { getDocumentLogger } from "../runtime-adapters"
import type { DocumentTable } from "../types"

const log = getDocumentLogger()

interface CheerioElement {
  tagName: string
}

export interface HTMLParseResult {
  text: string
  title?: string
  headings: HTMLHeading[]
  links: HTMLLink[]
  images: HTMLImage[]
  metadata: HTMLMetadata
  tables: DocumentTable[]
}

export interface HTMLHeading {
  level: number
  text: string
}

export interface HTMLLink {
  text: string
  href: string
  isExternal: boolean
}

export interface HTMLImage {
  src: string
  alt: string
  title?: string
}

export interface HTMLMetadata {
  title?: string
  description?: string
  keywords?: string[]
  author?: string
  ogTitle?: string
  ogDescription?: string
  ogImage?: string
}

export interface HTMLParseOptions {
  includeLinks?: boolean
  includeImages?: boolean
  includeTables?: boolean
  baseUrl?: string
}

const DEFAULT_OPTIONS: HTMLParseOptions = {
  includeLinks: true,
  includeImages: true,
  includeTables: true,
}

/**
 * Parse HTML content
 */
export async function parseHTML(
  content: string,
  options: HTMLParseOptions = {}
): Promise<HTMLParseResult> {
  const cheerio = await import("cheerio")
  const $ = cheerio.load(content)
  const opts = { ...DEFAULT_OPTIONS, ...options }

  // Remove script and style elements
  $("script, style, noscript").remove()

  // Extract metadata
  const metadata = extractMetadata($)

  // Extract title
  const title = $("title").text().trim() || metadata.title

  // Extract headings
  const headings = extractHeadings($)

  // Extract links
  const links = opts.includeLinks ? extractLinks($, opts.baseUrl) : []

  // Extract images
  const images = opts.includeImages ? extractImages($, opts.baseUrl) : []

  // Tables as typed grids, merged cells at their real columns.
  const tables = opts.includeTables ? htmlTables($) : []

  // Extract main text content
  const text = extractText($, title, headings, tables)

  return {
    text,
    title,
    headings,
    links,
    images,
    metadata,
    tables,
  }
}

/**
 * Extract metadata from HTML
 */
function extractMetadata($: CheerioAPI): HTMLMetadata {
  const getMeta = (name: string): string | undefined => {
    return (
      $(`meta[name="${name}"]`).attr("content") ||
      $(`meta[property="${name}"]`).attr("content") ||
      undefined
    )
  }

  const keywords = getMeta("keywords")

  return {
    title: $("title").text().trim() || undefined,
    description: getMeta("description"),
    keywords: keywords ? keywords.split(",").map((k) => k.trim()) : undefined,
    author: getMeta("author"),
    ogTitle: getMeta("og:title"),
    ogDescription: getMeta("og:description"),
    ogImage: getMeta("og:image"),
  }
}

/**
 * Extract headings from HTML
 */
function extractHeadings($: CheerioAPI): HTMLHeading[] {
  const headings: HTMLHeading[] = []

  $("h1, h2, h3, h4, h5, h6").each((_, el) => {
    const tagName = (el as CheerioElement).tagName.toLowerCase()
    const level = parseInt(tagName.charAt(1), 10)
    const text = $(el).text().trim()

    if (text) {
      headings.push({ level, text })
    }
  })

  return headings
}

/**
 * Extract links from HTML
 */
function extractLinks($: CheerioAPI, baseUrl?: string): HTMLLink[] {
  const links: HTMLLink[] = []
  const seen = new Set<string>()

  $("a[href]").each((_, el) => {
    let href = $(el).attr("href") || ""
    const text = $(el).text().trim()

    // Skip empty links and anchors
    if (!href || href.startsWith("#") || href.startsWith("javascript:")) {
      return
    }

    // Resolve relative URLs
    if (baseUrl && !href.startsWith("http")) {
      try {
        href = new URL(href, baseUrl).href
      } catch (error) {
        log.warn(`Failed to resolve relative URL: ${href}`, { error })
        // Keep original href if URL parsing fails
      }
    }

    // Skip duplicates
    if (seen.has(href)) {
      return
    }
    seen.add(href)

    const isExternal = isExternalHref(href, baseUrl)

    links.push({
      text: text || href,
      href,
      isExternal,
    })
  })

  return links
}

function isExternalHref(href: string, baseUrl?: string): boolean {
  if (!href.startsWith("http")) return false
  if (!baseUrl) return true

  try {
    return new URL(href).origin !== new URL(baseUrl).origin
  } catch {
    return !href.startsWith(baseUrl)
  }
}

/**
 * Extract images from HTML
 */
function extractImages($: CheerioAPI, baseUrl?: string): HTMLImage[] {
  const images: HTMLImage[] = []
  const seen = new Set<string>()

  $("img[src]").each((_, el) => {
    let src = $(el).attr("src") || ""
    const alt = $(el).attr("alt") || ""
    const title = $(el).attr("title")

    // Skip data URLs and empty sources
    if (!src || src.startsWith("data:")) {
      return
    }

    // Resolve relative URLs
    if (baseUrl && !src.startsWith("http")) {
      try {
        src = new URL(src, baseUrl).href
      } catch (error) {
        log.warn(`Failed to resolve relative image URL: ${src}`, { error })
        // Keep original src if URL parsing fails
      }
    }

    // Skip duplicates
    if (seen.has(src)) {
      return
    }
    seen.add(src)

    images.push({
      src,
      alt,
      title: title || undefined,
    })
  })

  return images
}

/**
 * Extract plain text from HTML
 */
function extractText(
  $: CheerioAPI,
  title?: string,
  headings?: HTMLHeading[],
  tables?: DocumentTable[]
): string {
  const parts: string[] = []

  if (title) {
    parts.push(`# ${title}`)
    parts.push("")
  }

  // Get body text with structure preserved
  const body = $("body").length > 0 ? $("body") : $("html")

  // Process main content areas first
  const mainContent = $('main, article, [role="main"]')
  const contentRoot = mainContent.length > 0 ? mainContent : body

  // Extract text with basic formatting
  const textContent = contentRoot
    .clone()
    .find('nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]')
    .remove()
    .end()
    .text()
    .replace(/\s+/g, " ")
    .trim()

  if (textContent) {
    parts.push(textContent)
  }

  // The tables row by row: the body text above runs their cells together,
  // which loses which value belongs to which row and column.
  if (tables && tables.length > 0) {
    parts.push("")
    parts.push("## Tables")
    for (const table of tables) {
      const { markdown } = tableToMarkdown(table)
      if (markdown) parts.push("", markdown)
    }
  }

  return parts.join("\n")
}

/**
 * Parse HTML file
 */
export async function parseHTMLFile(
  file: File,
  options: HTMLParseOptions = {}
): Promise<HTMLParseResult> {
  const content = await file.text()
  return parseHTML(content, options)
}

/**
 * Extract embeddable content from HTML
 */
export function extractHTMLEmbeddableContent(result: HTMLParseResult): string {
  const parts: string[] = []

  if (result.title) {
    parts.push(result.title)
  }

  if (result.metadata.description) {
    parts.push(result.metadata.description)
  }

  parts.push(result.text)

  return parts.join("\n\n")
}

const SAFE_MARKDOWN_SCHEMES = new Set(["http:", "https:", "mailto:"])

function sanitizeMarkdownUrl(raw: string): string {
  // Strip ASCII control characters / tabs / newlines that browsers ignore
  // during WHATWG URL scheme parsing (e.g. `java\tscript:alert(1)`).
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, "").trim()
  if (!cleaned) return ""
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(cleaned)
  if (schemeMatch) {
    if (!SAFE_MARKDOWN_SCHEMES.has(`${schemeMatch[1].toLowerCase()}:`)) {
      return ""
    }
  } else if (/^[\\/]{2}/.test(cleaned)) {
    return ""
  }
  return cleaned.replace(/\s/g, "%20").replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"))
}

/**
 * Convert HTML to Markdown-like text
 */
export async function htmlToMarkdown(content: string): Promise<string> {
  const cheerio = await import("cheerio")
  const $ = cheerio.load(content)
  const replaceWithText = (el: Parameters<typeof $>[0], text: string) => {
    $(el).replaceWith($("<span></span>").text(text))
  }

  // Remove unwanted elements
  $("script, style, noscript, nav, footer, header").remove()

  // Fenced code blocks BEFORE inline <code> so `<pre><code>...</code></pre>`
  // does not get double-wrapped with inline backticks and preserves raw `<T>`.
  $("pre").each((_, el) => {
    const text = $(el).text().replace(/\s+$/, "")
    $(el).replaceWith($("<div></div>").text(`\n\`\`\`\n${text}\n\`\`\`\n`))
  })

  // Inline elements FIRST — otherwise flattening a block via `.text()` strips
  // the inner anchors/emphasis before their own pass runs (the historical bug:
  // links inside <p> were lost). Innermost → outermost: code, strong, em, a.
  $("code").each((_, el) => {
    const text = $(el).text().trim()
    replaceWithText(el, `\`${text}\``)
  })
  $("strong, b").each((_, el) => {
    const text = $(el).text().trim()
    if (text) replaceWithText(el, `**${text}**`)
  })
  $("em, i").each((_, el) => {
    const text = $(el).text().trim()
    if (text) replaceWithText(el, `*${text}*`)
  })
  $("a").each((_, el) => {
    const text = $(el).text().trim()
    const href = sanitizeMarkdownUrl($(el).attr("href") || "")
    replaceWithText(el, href && text ? `[${text}](${href})` : text)
  })
  // Images — WeChat/article bodies lazy-load via data-src.
  $("img").each((_, el) => {
    const alt = $(el).attr("alt")?.trim() || ""
    const src = sanitizeMarkdownUrl($(el).attr("src") || $(el).attr("data-src") || "")
    replaceWithText(el, src ? `![${alt}](${src})` : "")
  })
  // Tables as GFM pipe tables. Their cells used to run together into one line
  // of text, and a merged cell shifted every value after it a column left.
  // Innermost first, so a table inside a cell becomes that cell's text; the
  // Markdown goes in as text, never parsed back as markup.
  for (const element of $("table").toArray().reverse()) {
    const { markdown } = tableToMarkdown(htmlTable($, $(element), 0))
    $(element).replaceWith($("<div></div>").text(`\n\n${markdown}\n\n`))
  }
  // Line breaks.
  $("br").each((_, el) => {
    replaceWithText(el, "\n")
  })

  // Block elements.
  $("h1, h2, h3, h4, h5, h6").each((_, el) => {
    const level = parseInt((el as CheerioElement).tagName.charAt(1), 10)
    const text = $(el).text().trim()
    replaceWithText(el, `\n${"#".repeat(level)} ${text}\n`)
  })
  $("blockquote").each((_, el) => {
    const text = $(el).text().trim()
    if (text) replaceWithText(el, `\n> ${text.split("\n").join("\n> ")}\n`)
  })
  $("ul, ol").each((_, el) => {
    const isOrdered = (el as CheerioElement).tagName === "ol"
    $(el)
      .find("li")
      .each((i, li) => {
        const text = $(li).text().trim()
        const prefix = isOrdered ? `${i + 1}.` : "-"
        replaceWithText(li, `${prefix} ${text}\n`)
      })
  })
  $("p").each((_, el) => {
    const text = $(el).text().trim()
    replaceWithText(el, `\n${text}\n`)
  })

  // Get final text
  let markdown = $("body").text() || $.root().text()

  // Clean up whitespace
  markdown = markdown
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  return markdown
}
