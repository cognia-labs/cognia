/**
 * Long code passes the Markdown and HTML parsers as one short line.
 *
 * Both parsers work through a code block line by line, 20 ms for 2,600 lines on
 * a fast desktop, only to hand back the text they were given. Here a stand-in
 * takes the place of the code while they run, and the code is put back into the
 * tree they return. Each step checks that the stand-in came back as exactly one
 * piece of code; if not, the parser runs again on the text as written.
 *
 * `markdown-renderer.heavy.test.ts` compares the trees with the real parsers',
 * which the Jest stand-ins replace elsewhere.
 */

import rehypeRaw from "rehype-raw"

interface Point {
  line: number
  column: number
  offset?: number
}

interface TreeNode {
  type?: string
  tagName?: string
  value?: string
  position?: { start?: Point; end?: Point }
  children?: TreeNode[]
}

/** Shorter code than this is parsed as it stands. */
export const LONG_CODE_CHARS = 4_000

/** A Unicode noncharacter, reserved for a program's own use; `latex-math.ts` uses those before it. */
const MARK = "\uFDEF"
const standIn = (index: number): string => `${MARK}${index}${MARK}`

const LINE_FEED = 10
/** What the parsers rewrite in code: these texts always go in as they are. */
const REWRITTEN = /[\0\r]/
/** An opening fence at the start of a line, which no quote or list item continues into. */
const OPENING_FENCE = /^(?:(`{3,})[^`\n]*|(~{3,})[^\n]*)$/gm

/** One long code body taken out of a document. */
interface Cut {
  /** Where the stand-in ends in the short document. */
  end: number
  /** Characters and lines the stand-in is short of. */
  chars: number
  lines: number
  code: string
}

function countLineFeeds(text: string): number {
  let count = 0
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === LINE_FEED) count++
  }
  return count
}

/**
 * The document with the body of every long fence replaced by its stand-in, or
 * null when there is none to replace.
 */
function shortenLongCode(document: string): { text: string; cuts: Cut[] } | null {
  if (document.length < LONG_CODE_CHARS || REWRITTEN.test(document) || document.includes(MARK)) {
    return null
  }
  const cuts: Cut[] = []
  let text = ""
  let kept = 0
  OPENING_FENCE.lastIndex = 0
  for (let match = OPENING_FENCE.exec(document); match; match = OPENING_FENCE.exec(document)) {
    const fence = (match[1] ?? match[2])!
    const start = OPENING_FENCE.lastIndex + 1
    const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`, "gm")
    closing.lastIndex = start
    const closed = closing.exec(document)
    if (!closed) break
    const code = document.slice(start, closed.index - 1)
    if (code.length >= LONG_CODE_CHARS) {
      const placeholder = standIn(cuts.length)
      text += document.slice(kept, start) + placeholder
      kept = closed.index - 1
      cuts.push({
        end: text.length,
        chars: code.length - placeholder.length,
        lines: countLineFeeds(code),
        code,
      })
    }
    OPENING_FENCE.lastIndex = closing.lastIndex
  }
  return cuts.length > 0 ? { text: text + document.slice(kept), cuts } : null
}

function visit(node: TreeNode, visitor: (node: TreeNode, parent?: TreeNode) => void): void {
  const pending: Array<[TreeNode, TreeNode | undefined]> = [[node, undefined]]
  while (pending.length > 0) {
    const [current, parent] = pending.pop()!
    visitor(current, parent)
    for (const child of current.children ?? []) pending.push([child, current])
  }
}

/** Put the code back. False when a stand-in is not the whole of one code block. */
function restoreLongCode(tree: TreeNode, cuts: readonly Cut[]): boolean {
  const found: TreeNode[] = []
  let marks = 0
  visit(tree, (node) => {
    if (!node.value?.includes(MARK)) return
    marks++
    if (node.type !== "code") return
    const index = cuts.findIndex((_, at) => node.value === standIn(at))
    if (index !== -1) found[index] = node
  })
  if (marks !== cuts.length || cuts.some((_, index) => !found[index])) return false

  cuts.forEach((cut, index) => {
    found[index]!.value = cut.code
  })
  // Two nodes may hold the same point object; it moves once.
  const moved = new Set<Point>()
  const move = (point: Point | undefined) => {
    if (point?.offset === undefined || moved.has(point)) return
    moved.add(point)
    const before = cuts.filter((cut) => point.offset! > cut.end)
    for (const cut of before) {
      point.offset += cut.chars
      point.line += cut.lines
    }
  }
  visit(tree, (node) => {
    move(node.position?.start)
    move(node.position?.end)
  })
  return true
}

/** Display math looks for its end beyond the block it starts in, code included. */
const LOOKS_AHEAD = /\$\$|\\\[/

interface Processor {
  parser?: (document: string, file: unknown) => unknown
}

/** remark step: parse long fenced code as one line. Comes after every step that wraps the parser. */
export function remarkLongCode(this: unknown): void {
  const processor = this as Processor
  const parse = processor.parser
  if (!parse) return
  processor.parser = (document, file) => {
    const short = shortenLongCode(document)
    if (short && !LOOKS_AHEAD.test(short.text)) {
      const tree = parse(short.text, file)
      if (restoreLongCode(tree as TreeNode, short.cuts)) return tree
    }
    return parse(document, file)
  }
}

/** An HTML parser drops a line feed right after `<pre>`, here the code's first blank line. */
function firstTextOfPre(node: TreeNode): TreeNode | undefined {
  const text = node.tagName === "pre" ? node.children?.[0]?.children?.[0] : undefined
  return text?.type === "text" && text.value?.startsWith("\n") ? text : undefined
}

/** rehype step before `rehype-raw`: give it the line feed it drops, so code keeps its own. */
export function rehypeKeepFirstBlankLine() {
  return (tree: unknown): void =>
    visit(tree as TreeNode, (node) => {
      const text = firstTextOfPre(node)
      if (text) text.value = `\n${text.value}`
    })
}

type RawTransform = (tree: TreeNode, file: unknown) => TreeNode

/**
 * `rehype-raw` with long code held back from the HTML parser; the tree is the
 * same. Not for Streamdown, which draws HTML as text unless it is handed
 * `rehype-raw` itself.
 */
export function rehypeRawLongCode(this: unknown): RawTransform {
  const raw = (rehypeRaw as unknown as (this: unknown) => RawTransform).call(this)
  return (tree, file) => {
    const held: Array<{ node: TreeNode; code: string }> = []
    const dropped = new Set<TreeNode>()
    visit(tree, (node, parent) => {
      const first = firstTextOfPre(node)
      if (first) dropped.add(first)
      const code = node.value
      if (node.type !== "text" || parent?.tagName !== "code" || code === undefined) return
      if (code.length < LONG_CODE_CHARS || code.includes("\0") || code.includes(MARK)) return
      held.push({ node, code })
    })
    if (held.length === 0) return raw(tree, file)

    held.forEach(({ node }, index) => {
      node.value = standIn(index)
    })
    let result: TreeNode
    try {
      result = raw(tree, file)
    } finally {
      for (const { node, code } of held) node.value = code
    }
    const found = new Map<string, TreeNode>()
    let marks = 0
    visit(result, (node) => {
      if (!node.value?.includes(MARK)) return
      marks++
      if (node.type === "text") found.set(node.value, node)
    })
    if (marks !== held.length || held.some((_, index) => !found.has(standIn(index)))) {
      return raw(tree, file)
    }
    held.forEach(({ node, code }, index) => {
      found.get(standIn(index))!.value = dropped.has(node) ? code.slice(1) : code
    })
    return result
  }
}
