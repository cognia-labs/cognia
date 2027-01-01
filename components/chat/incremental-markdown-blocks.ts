/**
 * A chat message as the Markdown blocks it is drawn in, each its own tree.
 *
 * Streamdown renders a streaming reply block by block, and a long finished
 * reply is mounted in groups of blocks. A tree only sees its own source, so
 * what Markdown resolves across a whole document is settled here, before the
 * blocks are rendered: where one block ends ({@link splitMarkdownBlocks}), and
 * which link and footnote definitions each one needs
 * ({@link createMarkdownReferenceLinker}).
 */

import { Lexer, type Token, type Tokens } from "marked"
import { parseMarkdownIntoBlocks } from "streamdown"

import { displayMathRanges } from "@/components/chat/markdown/latex-math"

export type MarkdownBlockParser = (markdown: string) => string[]

/**
 * What makes Streamdown's splitter return a text whole (a footnote mark, a
 * link definition), count `$$` by itself, or hand back a normalized copy (CR).
 */
const SPLITTER_SPECIAL = /\r\n?|\[\^|\]:|\$\$/g

/** A line that is, so far, no more than a list marker being typed. */
const PENDING_MARKER = /^ {0,3}(?:[-*+]|\d{1,9}[.)]?)[ \t]*$/
const LIST_BLOCK = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/

/**
 * `markdown` cut into blocks that render on their own as they do together.
 * Concatenated they are the source.
 *
 * Streamdown's splitter finds the blocks, in a copy of the same length with
 * the syntax it gives up on masked. Two cuts it cannot judge are then undone:
 * inside display math (a formula line may start with `-`, `+` or `>`), and
 * before a marker still being typed that will continue the list above it.
 */
export function splitMarkdownBlocks(
  markdown: string,
  parse: MarkdownBlockParser = parseMarkdownIntoBlocks
): string[] {
  const masked = markdown.replace(SPLITTER_SPECIAL, (match) => {
    if (match === "\r\n") return " \n"
    if (match === "\r") return "\n"
    return match === "$$" ? ".." : `${match === "]:" ? "]" : "["}.`
  })
  const ranges = displayMathRanges(markdown)
  const blocks: string[] = []
  let start = 0
  let end = 0
  let range = 0
  for (const block of parse(masked)) {
    end += block.length
    while (range < ranges.length && ranges[range][1] <= end) range++
    if (range < ranges.length && ranges[range][0] < end) continue
    blocks.push(markdown.slice(start, end))
    start = end
  }
  if (end !== markdown.length) return markdown ? [markdown] : []

  const tail = blocks.at(-1)
  const before = blocks.at(-2)
  if (tail && before && PENDING_MARKER.test(tail) && LIST_BLOCK.test(before)) {
    blocks.splice(-2, 2, before + tail)
  }
  return blocks
}

/**
 * Wrap a full Markdown block parser with append-only streaming reuse.
 *
 * Streamdown's blocks preserve the source text when concatenated. That lets
 * us keep every stable block and reparse only the final, potentially
 * incomplete block plus newly appended text. Replacements and parsers that do
 * not preserve source text automatically fall back to a full parse.
 *
 * Reuse asks only that the text before the last block is unchanged, not that
 * the whole previous text is a prefix. Streamdown runs `remend` over the text
 * before it parses, and remend closes whatever the tail left open (`**bold`
 * becomes `**bold**`), so the text it hands over is not append-only: the
 * closing markers of one delta are not a prefix of the next. Requiring a full
 * prefix made every frame with an open marker a full reparse. remend only
 * rewrites that unfinished tail, which is the block this parser reparses
 * anyway, so the settled blocks before it are kept as they are.
 */
export function createIncrementalMarkdownBlockParser(
  parseMarkdownIntoBlocks: MarkdownBlockParser
): MarkdownBlockParser {
  let previousText: string | null = null
  let previousBlocks: string[] = []
  let preservesSource = false
  let stableLength = 0

  return (markdown) => {
    if (markdown === previousText) return previousBlocks

    let blocks: string[]
    const canReuse =
      previousText !== null &&
      previousBlocks.length > 0 &&
      preservesSource &&
      markdown.length >= stableLength &&
      markdown.startsWith(previousText.slice(0, stableLength))

    if (canReuse) {
      const stableBlocks = previousBlocks.slice(0, -1)
      const tail = markdown.slice(stableLength)
      const tailBlocks = parseMarkdownIntoBlocks(tail)
      preservesSource = tailBlocks.join("") === tail
      blocks = [...stableBlocks, ...tailBlocks]
      if (!preservesSource) {
        blocks = parseMarkdownIntoBlocks(markdown)
        preservesSource = blocks.join("") === markdown
      }
    } else {
      blocks = parseMarkdownIntoBlocks(markdown)
      preservesSource = blocks.join("") === markdown
    }

    previousText = markdown
    previousBlocks = blocks
    stableLength = markdown.length - (blocks.at(-1)?.length ?? 0)
    return blocks
  }
}

/** What a block defines for the whole document, and which definitions it asks for. */
interface BlockReferences {
  /** Link definitions by label, as they are written. */
  links: ReadonlyMap<string, string>
  /** Labels of the footnotes it defines. */
  notes: ReadonlySet<string>
  /** Labels in brackets: link labels, and footnote labels with their `^`. */
  uses: ReadonlySet<string>
}

const NO_REFERENCES: BlockReferences = { links: new Map(), notes: new Set(), uses: new Set() }

const BRACKETED = /\[((?:\\.|[^[\]\\])+)\]/g
const NOTE_DEFINITION = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*\[\^([^\]\s]+)\]:/gm

/** A label as Markdown compares it. */
function normalizeLabel(label: string): string {
  return label.replace(/\s+/g, " ").trim().toLowerCase().toUpperCase()
}

function readReferences(block: string): BlockReferences {
  if (!block.includes("[")) return NO_REFERENCES
  const links = new Map<string, string>()
  let literal = true
  const visit = (tokens: readonly Token[]) => {
    for (const token of tokens) {
      if (token.type !== "code" && token.type !== "space") literal = false
      if (token.type === "def") {
        const { tag, raw } = token as Tokens.Def
        const label = normalizeLabel(tag)
        if (!label.startsWith("^") && !links.has(label)) links.set(label, raw.trim())
      }
      const { tokens: children, items } = token as { tokens?: Token[]; items?: Tokens.ListItem[] }
      if (children) visit(children)
      if (items) visit(items)
    }
  }
  // The block lexer expects the line endings `Lexer.lex` normalizes.
  visit(new Lexer({ gfm: true }).blockTokens(block.replace(/\r\n?/g, "\n")))
  if (literal) return NO_REFERENCES

  const notes = new Set<string>()
  const uses = new Set<string>()
  for (const [, label] of block.matchAll(NOTE_DEFINITION)) notes.add(normalizeLabel(`^${label}`))
  for (const [, label] of block.matchAll(BRACKETED)) uses.add(normalizeLabel(label))
  return { links, notes, uses }
}

/** The blocks to render for the source blocks given, in order. */
export interface LinkedMarkdownBlocks {
  /** One source per tree. */
  contents: string[]
  /**
   * Index of the tree that holds the message's footnotes, or -1. It gathers
   * every block from the first footnote mark on: a footnote section belongs to
   * the tree its marks are in.
   */
  footnotes: number
}

/**
 * Give each block the definitions it refers to, so it renders as it would
 * inside the whole document. A block that uses a link label defined elsewhere
 * is prefixed with that definition (which draws nothing); footnotes gather
 * their blocks into one tree. When a definition arrives late, the blocks that
 * use it get a new source and the others keep the string they had, so their
 * renders stay memoized. One linker per message.
 */
export function createMarkdownReferenceLinker(): (blocks: string[]) => LinkedMarkdownBlocks {
  let previousBlocks: string[] = []
  let references: BlockReferences[] = []
  let previous: LinkedMarkdownBlocks = { contents: [], footnotes: -1 }
  let previousPrefixes: string[] = []

  return (blocks) => {
    if (blocks === previousBlocks) return previous
    references = blocks.map((block, index) =>
      block === previousBlocks[index] ? references[index] : readReferences(block)
    )

    // The first definition of a label wins, as in one document.
    const links = new Map<string, { block: number; source: string }>()
    const notes = new Set<string>()
    for (const [block, own] of references.entries()) {
      for (const [label, source] of own.links) {
        if (!links.has(label)) links.set(label, { block, source })
      }
      for (const label of own.notes) notes.add(label)
    }
    if (links.size === 0 && notes.size === 0) {
      previousBlocks = blocks
      previousPrefixes = []
      previous = { contents: blocks, footnotes: -1 }
      return previous
    }

    const footnotes = notes.size
      ? references.findIndex(
          (own) => own.notes.size > 0 || [...own.uses].some((label) => notes.has(label))
        )
      : -1
    const trees = footnotes === -1 ? blocks.length : footnotes + 1
    const prefixes: string[] = []
    const contents: string[] = []
    for (let tree = 0; tree < trees; tree++) {
      const last = tree === footnotes ? blocks.length - 1 : tree
      const needed = new Set<string>()
      for (let block = tree; block <= last; block++) {
        for (const label of references[block].uses) {
          const link = links.get(label)
          if (link && (link.block < tree || link.block > last)) needed.add(link.source)
        }
      }
      const prefix = needed.size ? `${[...needed].join("\n")}\n\n` : ""
      prefixes.push(prefix)
      contents.push(
        last === tree && blocks[tree] === previousBlocks[tree] && previousPrefixes[tree] === prefix
          ? previous.contents[tree]
          : prefix + blocks.slice(tree, last + 1).join("")
      )
    }
    previousBlocks = blocks
    previousPrefixes = prefixes
    previous = { contents, footnotes }
    return previous
  }
}
