/**
 * Ids inside one chat message: headings, anchors its author wrote, and
 * footnotes.
 *
 * Every message on the page shares one document, so each id carries its
 * message's scope (`<scope>-setup`). Within a message a name is given once,
 * checked against the names really given, and a link to `#setup` is pointed at
 * the element that got the name. `rehypeMessageAnchors` does this per tree.
 *
 * A message drawn as several trees (the blocks of a streaming reply, the
 * lazily mounted sections of a long one) names its anchors in one ordered pass
 * over the trees' sources ({@link createMessageAnchorIndex}) and hands each
 * tree its own names, so ids match what one tree would have produced in any
 * mount order.
 */

import { Lexer, type Token, type Tokens } from "marked"
import type { Options as ReactMarkdownOptions } from "react-markdown"

import { rehypeInlineLinks } from "./rehype-inline-links"

type RehypePlugins = NonNullable<ReactMarkdownOptions["rehypePlugins"]>

interface HastNode {
  type?: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/**
 * The anchors of one tree in document order: the key it is found by (a
 * heading's slug, an authored id) and the name the message gave it.
 */
export type AnchorNames = ReadonlyArray<readonly [key: string, name: string]>

export interface MessageAnchorOptions {
  /** Prefix of every id of the message; see {@link anchorScope}. */
  scope: string
  /** Names from the message's index. Without them the tree is the whole message. */
  names?: AnchorNames
}

/** `rehype-sanitize` prefixes every `id` and `name` with this (`clobberPrefix`). */
const SANITIZE_PREFIX = "user-content-"

/**
 * Handed to `mdast-util-to-hast` for footnotes. Slugs never contain `_`, so no
 * heading can take a footnote's name.
 */
const FOOTNOTE_PREFIX = "footnote_"
/** Both engines' mdast-to-hast options for chat Markdown. */
export const chatRemarkRehypeOptions: NonNullable<ReactMarkdownOptions["remarkRehypeOptions"]> = {
  clobberPrefix: FOOTNOTE_PREFIX,
}
/** The id `mdast-util-to-hast` gives the footnote section's heading, unprefixed. */
const FOOTNOTE_LABEL = "footnote-label"
const FOOTNOTE_LABEL_NAME = `${FOOTNOTE_PREFIX}label`

/** `id` as a scope: only characters an id and a URL fragment take as they are. */
export function anchorScope(id: string): string {
  return id.replace(/[^\p{L}\p{N}_-]/gu, "_")
}

/** GitHub-style slug: lower case, letters/numbers/`-`/`_`, spaces to dashes. */
export function markdownHeadingSlug(value: string): string {
  return value
    .toLocaleLowerCase()
    .trim()
    .replace(/[^\p{Letter}\p{Number}\s_-]/gu, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
}

/** Names given so far, each with the last number appended to it. */
type GivenNames = Map<string, number>

/**
 * Give `key` a name no anchor has: itself, else the first free `key-1`,
 * `key-2`. The search goes on from the last number used for `key`, so naming
 * every heading of a message is linear in their number.
 */
function giveName(key: string, given: GivenNames, earlier?: GivenNames): string {
  const last = (name: string) => given.get(name) ?? earlier?.get(name)
  let count = last(key)
  if (count === undefined) {
    given.set(key, 0)
    return key
  }
  let name: string
  do name = `${key}-${++count}`
  while (last(name) !== undefined)
  given.set(key, count)
  given.set(name, 0)
  return name
}

// ── One tree ─────────────────────────────────────────────────────────────────

function nodeText(node: HastNode): string {
  if (node.type === "text") return node.value ?? ""
  return node.children?.map(nodeText).join("") ?? ""
}

function withoutSanitizePrefix(id: string): string {
  return id.startsWith(SANITIZE_PREFIX) ? id.slice(SANITIZE_PREFIX.length) : id
}

/** The id the author or the footnote extension gave an element. */
function authoredId(node: HastNode): string | undefined {
  const { id, name } = node.properties ?? {}
  if (typeof id === "string" && id) return withoutSanitizePrefix(id)
  // `<a name>`, the older way to write an anchor.
  if (node.tagName === "a" && typeof name === "string" && name) return withoutSanitizePrefix(name)
  return undefined
}

function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment)
  } catch {
    return fragment
  }
}

interface TreeAnchor {
  node: HastNode
  key: string
}

/** The names of `anchors`, by position when the lists agree and by key when they do not. */
function namesFor(
  anchors: readonly TreeAnchor[],
  names: AnchorNames | undefined
): Array<string | undefined> {
  if (!names) {
    const given: GivenNames = new Map()
    return anchors.map(({ key }) => giveName(key, given))
  }
  if (names.length === anchors.length) return names.map(([, name]) => name)
  let next = 0
  return anchors.map(({ key }) => {
    const found = names.findIndex(([candidate], index) => index >= next && candidate === key)
    if (found === -1) return undefined
    next = found + 1
    return names[found][1]
  })
}

/**
 * Give a tree's anchors their ids and point its `#…` links at them. Runs after
 * sanitization, so the ids it adds are the app's own, and before KaTeX, whose
 * output would put a formula's source in a heading's text.
 *
 * A link inside the message is marked with `data-message-anchor`, the id it
 * goes to: `ChatLink` scrolls there itself, and the mark tells it apart from a
 * `#…` a URL policy would otherwise have to judge.
 *
 * The options travel as JSON, not in a closure, because Streamdown caches a
 * processor per plugin name and JSON options.
 */
export function rehypeMessageAnchors({ scope, names }: MessageAnchorOptions) {
  return (tree: unknown) => {
    if (!tree || typeof tree !== "object") return
    const anchors: TreeAnchor[] = []
    const links: Array<Record<string, unknown>> = []
    const taken = new Set<string>()
    const setId = (node: HastNode, name: string | undefined) => {
      const { id: _id, name: _name, ...properties } = node.properties ?? {}
      const free = name !== undefined && !taken.has(name)
      if (free) taken.add(name)
      node.properties = free ? { ...properties, id: `${scope}-${name}` } : properties
    }

    const visit = (node: HastNode, inFootnotes: boolean) => {
      const properties = node.properties
      const id = authoredId(node)
      const inSection = inFootnotes || properties?.dataFootnotes !== undefined
      if (id === FOOTNOTE_LABEL && inSection) setId(node, FOOTNOTE_LABEL_NAME)
      else if (id?.startsWith(FOOTNOTE_PREFIX)) setId(node, id)
      else if (id) anchors.push({ node, key: id })
      else if (/^h[1-6]$/.test(node.tagName ?? "")) {
        const key = markdownHeadingSlug(nodeText(node))
        if (key) anchors.push({ node, key })
      }
      for (const child of node.children ?? []) visit(child, inSection)
    }
    visit(tree as HastNode, false)
    namesFor(anchors, names).forEach((name, index) => setId(anchors[index].node, name))

    const collect = (node: HastNode) => {
      if (node.properties) links.push(node.properties)
      node.children?.forEach(collect)
    }
    collect(tree as HastNode)
    for (const properties of links) {
      const { href } = properties
      if (typeof href === "string" && href.length > 1 && href.startsWith("#")) {
        const name = withoutSanitizePrefix(decodeFragment(href.slice(1)))
        const slug = markdownHeadingSlug(name)
        const target = `${scope}-${!taken.has(name) && taken.has(slug) ? slug : name}`
        properties.href = `#${encodeURI(target)}`
        properties.dataMessageAnchor = target
      }
      for (const attribute of ["ariaDescribedBy", "ariaLabelledBy"]) {
        const value = properties[attribute]
        if (value === undefined) continue
        const ids = Array.isArray(value) ? value.map(String) : String(value).split(/\s+/)
        properties[attribute] = ids.map((id) => {
          const name = withoutSanitizePrefix(id)
          return `${scope}-${name === FOOTNOTE_LABEL ? FOOTNOTE_LABEL_NAME : name}`
        })
      }
    }
  }
}

/**
 * `plugins` with the anchor step for `options`, after the sanitizer and the
 * in-app links, in place of the step the list already has. A new list each
 * call; callers keep it stable.
 */
export function withMessageAnchors(
  plugins: RehypePlugins,
  options: MessageAnchorOptions
): RehypePlugins {
  const step: RehypePlugins[number] = [rehypeMessageAnchors, options]
  const own = plugins.findIndex(
    (plugin) => Array.isArray(plugin) && plugin[0] === rehypeMessageAnchors
  )
  if (own !== -1) return [...plugins.slice(0, own), step, ...plugins.slice(own + 1)]
  const after = plugins.findIndex((plugin) => plugin === rehypeInlineLinks)
  const at = after === -1 ? plugins.length : after + 1
  return [...plugins.slice(0, at), step, ...plugins.slice(at)]
}

// ── Several trees ────────────────────────────────────────────────────────────

const ENTITY = /&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]*));/gi
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
}

/** Entities as a slug reads them: one not listed is a symbol, which a slug drops. */
function decodeEntities(text: string): string {
  return text.replace(ENTITY, (match, dec: string, hex: string, named: string) => {
    if (named) return NAMED_ENTITIES[named.toLowerCase()] ?? ""
    const code = dec ? Number(dec) : parseInt(hex, 16)
    return code <= 0x10ffff ? String.fromCodePoint(code) : match
  })
}

function inlineTokenText(tokens: readonly Token[] | undefined): string {
  let text = ""
  for (const token of tokens ?? []) {
    // A tag carries no text (what stands between tags is its own token), nor
    // does an image.
    if (token.type === "html" || token.type === "image") continue
    if (token.type === "br") text += "\n"
    const { tokens: nested, text: own = "" } = token as { tokens?: Token[]; text?: string }
    if (nested?.length) text += inlineTokenText(nested)
    else text += token.type === "codespan" ? own : decodeEntities(own)
  }
  return text
}

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g
const HTML_TAG = /<([a-z][a-z0-9-]*)\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi
const HTML_ANCHOR = /(?:^|\s)(id|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi

function htmlAnchorKeys(html: string): string[] {
  const keys: string[] = []
  const source = html.replace(HTML_COMMENT, "")
  for (const match of source.matchAll(HTML_TAG)) {
    const tag = match[1].toLowerCase()
    const written = [...match[2].matchAll(HTML_ANCHOR)].map(
      ([, attribute, double, single, bare]) =>
        [attribute.toLowerCase(), decodeEntities(double ?? single ?? bare)] as const
    )
    const id =
      written.find(([attribute]) => attribute === "id")?.[1] ||
      (tag === "a" && written.find(([attribute]) => attribute === "name")?.[1])
    if (id) keys.push(id)
    else if (/^h[1-6]$/.test(tag)) {
      const start = match.index + match[0].length
      const close = source.slice(start).search(new RegExp(`</${tag}\\s*>`, "i"))
      const inner = source.slice(start, close === -1 ? undefined : start + close)
      const key = markdownHeadingSlug(decodeEntities(inner.replace(/<[^>]*>/g, "")))
      if (key) keys.push(key)
    }
  }
  return keys
}

/** A heading in either style, or an HTML tag: the only sources of an anchor. */
const MAY_HOLD_ANCHOR =
  /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*#{1,6}(?:[ \t]|$)|^[ \t>]*(?:=+|-+)[ \t]*$|<[a-z]/im

/**
 * The keys {@link rehypeMessageAnchors} finds in the tree of a Markdown source,
 * in order, read from `marked`'s tokens: a tree that has not rendered yet
 * already counts for the ones after it. `null` when the source cannot hold any.
 * Footnotes are left out, as their names never collide.
 */
export function anchorKeysFromSource(source: string): string[] | null {
  if (!MAY_HOLD_ANCHOR.test(source)) return null
  const keys: string[] = []
  const walk = (tokens: readonly Token[]) => {
    for (const token of tokens) {
      if (token.type === "html") {
        keys.push(...htmlAnchorKeys((token as Tokens.HTML).raw))
        continue
      }
      if (token.type === "heading") {
        const key = markdownHeadingSlug(inlineTokenText((token as Tokens.Heading).tokens))
        if (key) keys.push(key)
      }
      const { tokens: nested } = token as { tokens?: Token[] }
      if (nested) walk(nested)
      if (token.type === "list") walk((token as Tokens.List).items)
      if (token.type === "table") {
        const { header, rows } = token as Tokens.Table
        for (const row of [header, ...rows]) for (const cell of row) walk(cell.tokens)
      }
    }
  }
  walk(new Lexer({ gfm: true }).lex(source))
  return keys
}

/** The names of every anchor of a message drawn as several trees. */
export interface MessageAnchorIndex {
  /**
   * Register the trees' sources, in order. Returns whether a tree before the
   * last one may have been named anew.
   */
  update(sources: readonly string[]): boolean
  /**
   * The names of tree `index`, or `null` when it holds no anchor. The same
   * array for as long as the names are the same.
   */
  namesOf(index: number): AnchorNames | null
  /** The tree that holds the anchor called `name`, or -1. */
  treeOf(name: string): number
}

/**
 * Name the anchors of a message tree by tree. While a reply streams only its
 * last tree is named again: the ones before it are settled, and a change in one
 * of them (a late link definition in a heading) starts the pass over.
 */
export function createMessageAnchorIndex(): MessageAnchorIndex {
  let sources: readonly string[] = []
  const names: Array<AnchorNames | null> = []
  let given: GivenNames = new Map()
  /** How many trees `given` counts. */
  let settled = 0

  const nameTree = (index: number, into: GivenNames, earlier?: GivenNames) => {
    const keys = anchorKeysFromSource(sources[index])
    const next = keys?.map((key) => [key, giveName(key, into, earlier)] as const) ?? null
    const before = names[index]
    const unchanged =
      before?.length === next?.length &&
      (next ?? []).every(([key, name], at) => before?.[at][0] === key && before[at][1] === name)
    if (!unchanged || before === undefined) names[index] = next
  }

  return {
    update(nextSources) {
      if (nextSources === sources) return false
      const last = nextSources.length - 1
      let kept = 0
      while (kept < settled && kept < last && nextSources[kept] === sources[kept]) kept++
      const restarted = kept < settled
      if (restarted) {
        given = new Map()
        settled = 0
      }
      sources = nextSources
      names.length = Math.min(names.length, sources.length)
      for (; settled < last; settled++) nameTree(settled, given)
      if (last >= 0) nameTree(last, new Map(), given)
      return restarted
    },
    namesOf: (index) => names[index] ?? null,
    treeOf: (name) =>
      names.findIndex((tree) => tree?.some(([, candidate]) => candidate === name) ?? false),
  }
}
