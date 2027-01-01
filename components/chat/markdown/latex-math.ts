/**
 * Where LaTeX starts and ends in chat Markdown.
 *
 * Models write math as `$…$`, `$$…$$`, `\(…\)` and `\[…\]`. The delimiters are
 * read while the Markdown is parsed, as syntax of its own, so text the parser
 * takes literally (a fence, indented code, a code span, an escaped `\\(`) is
 * never touched: what the author wrote is what the page, the copy button and
 * the download carry.
 *
 * One rule decides every case, in two functions over the source:
 *
 *   - {@link displayMathAt}: a formula alone on its line or lines is display
 *     math, whether its delimiters share one line or not;
 *   - {@link inlineMathAt}: the same delimiters inside a sentence are inline.
 *
 * Three readers share them: the micromark syntax both engines parse with
 * ({@link remarkChatMath}), the block splitter of a streaming reply
 * (`incremental-markdown-blocks.ts`), and the shield that keeps Streamdown's
 * completion of unfinished Markdown out of formulas ({@link shieldMath}).
 */

import remarkMath from "remark-math"

/** Offsets of a formula's content and of the character after its closing delimiter. */
export interface MathSpan {
  contentStart: number
  contentEnd: number
  end: number
}

/** A formula, or an opening delimiter whose closing one has not arrived. */
export type MathScan = (MathSpan & { closed: true }) | { contentStart: number; closed: false }

/** What comes before a line's own content: indentation, quote and list markers. Sticky. */
const LINE_CONTENT = /[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*/y
/** A code fence; one of backticks has none after them on its line. Sticky. */
const FENCE = /~{3,}|`{3,}(?![^`\r\n]*`)/y
/** The rest of a line holds nothing but spaces (and blockquote markers). Sticky. */
const BLANK_REST = /[ \t>]*(?=[\r\n]|$)/y

function matchesAt(pattern: RegExp, source: string, offset: number): boolean {
  pattern.lastIndex = offset
  return pattern.test(source)
}

/** The offset where the content of the line at `offset` starts. */
function lineContentAt(source: string, offset: number): number {
  LINE_CONTENT.lastIndex = offset
  return offset + (LINE_CONTENT.exec(source)?.[0].length ?? 0)
}

/** The code fence whose line starts at `offset`, if that line opens one. */
function fenceAt(source: string, offset: number): string | undefined {
  FENCE.lastIndex = lineContentAt(source, offset)
  return FENCE.exec(source)?.[0]
}

function runLength(source: string, offset: number, char: string): number {
  let end = offset
  while (source[end] === char) end++
  return end - offset
}

function isBlank(source: string, from: number, to: number): boolean {
  for (let at = from; at < to; at++) if (!/\s/.test(source[at])) return false
  return true
}

/**
 * The display formula opening at `offset`, which the caller knows to be the
 * first character of a line's content. `null` when the delimiter there is not
 * display math: text follows the closing one (a sentence), a second `\[` opens
 * first, or a code fence starts before it closes.
 */
export function displayMathAt(source: string, offset: number): MathScan | null {
  const bracket = source.startsWith("\\[", offset)
  const dollars = bracket ? 0 : runLength(source, offset, "$")
  if (!bracket && dollars < 2) return null
  const contentStart = offset + (bracket ? 2 : dollars)
  const closes = (contentEnd: number, end: number): MathScan | null =>
    matchesAt(BLANK_REST, source, end) && !(bracket && isBlank(source, contentStart, contentEnd))
      ? { closed: true, contentStart, contentEnd, end }
      : null

  for (let at = contentStart; at < source.length; at++) {
    const char = source[at]
    if (char === "\n") {
      if (fenceAt(source, at + 1)) return null
    } else if (char === "\\") {
      const next = source[at + 1]
      if (bracket && next === "]") return closes(at, at + 2)
      if (bracket && next === "[") return null
      // A pair: `\\` before a bracket, or an escaped dollar, closes nothing.
      if (next !== "\n") at++
    } else if (char === "$" && !bracket) {
      const run = runLength(source, at, "$")
      if (run >= dollars) return closes(at, at + run)
      at += run - 1
    }
  }
  return { closed: false, contentStart }
}

/**
 * The inline formula opening at `offset`. A code span inside it wins, as it
 * does over every other inline construct, and a paragraph end closes the
 * search: `closed: false` means the source itself ended first.
 */
export function inlineMathAt(source: string, offset: number): MathScan | null {
  const dollars = runLength(source, offset, "$")
  const open = source[offset + 1]
  if (!dollars && !(source[offset] === "\\" && (open === "(" || open === "["))) return null
  const close = open === "(" ? ")" : "]"
  const contentStart = offset + (dollars || 2)
  const closes = (contentEnd: number, end: number): MathScan | null =>
    isBlank(source, contentStart, contentEnd)
      ? null
      : { closed: true, contentStart, contentEnd, end }

  for (let at = contentStart; at < source.length; at++) {
    const char = source[at]
    if (char === "\n") {
      if (at + 1 < source.length && matchesAt(BLANK_REST, source, at + 1)) return null
    } else if (char === "\\") {
      const next = source[at + 1]
      if (!dollars && next === close) return closes(at, at + 2)
      if (!dollars && next === open) return null
      if (next !== "\n") at++
    } else if (char === "`") {
      const run = runLength(source, at, "`")
      if (codeSpanEnd(source, at, run) !== -1) return null
      at += run - 1
    } else if (char === "$" && dollars) {
      const run = runLength(source, at, "$")
      if (run === dollars) return closes(at, at + run)
      at += run - 1
    }
  }
  return { closed: false, contentStart }
}

/** Offset after the code span whose `run` backticks open at `offset`, or -1. */
function codeSpanEnd(source: string, offset: number, run: number): number {
  for (let at = offset + run; at < source.length; at++) {
    if (source[at] === "\n") {
      if (matchesAt(BLANK_REST, source, at + 1)) return -1
    } else if (source[at] === "`") {
      const length = runLength(source, at, "`")
      if (length === run) return at + length
      at += length - 1
    }
  }
  return -1
}

// ── micromark syntax ─────────────────────────────────────────────────────────

/** The parts of micromark's tokenizer the constructs below use; it ships no types at the root. */
type Code = number | null
type State = (code: Code) => State | undefined
interface Effects {
  enter(type: string): unknown
  exit(type: string): unknown
  consume(code: Code): void
}
interface TokenizeContext {
  now(): { offset: number; line: number }
  events: Array<[string, { type: string }, { sliceSerialize(token: unknown, tabs: true): string }]>
  interrupt?: boolean
  parser: { lazy: Record<number, boolean> }
}
type Tokenize = (this: TokenizeContext, effects: Effects, ok: State, nok: State) => State
interface Construct {
  name: string
  tokenize: Tokenize
  concrete?: boolean
  previous?: (this: TokenizeContext, code: Code) => boolean
}

const DOLLAR = 36
const BACKSLASH = 92
/** CR, LF and CRLF are negative character codes in micromark. */
const isEol = (code: Code): boolean => code !== null && code < -2
/** Space, tab, and the virtual spaces a tab expands to. */
const isSpace = (code: Code): boolean => code === 32 || code === -2 || code === -1

/**
 * Display math as a flow construct. It emits the tokens remark-math's own
 * fences do, so the tree is the same `math` node. `concrete` keeps a formula
 * line that starts with `-`, `+` or `>` from opening a list or quote; that is
 * only safe because the formula is known to close before it is entered.
 */
function displayMath(sourceOf: () => string): Construct {
  return {
    name: "chatDisplayMath",
    concrete: true,
    tokenize(effects, ok, nok) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark passes the tokenizer as `this`
      const self = this
      const tail = self.events.at(-1)
      const indent =
        tail && tail[1].type === "linePrefix" ? tail[2].sliceSerialize(tail[1], true).length : 0
      const source = sourceOf()
      let math: MathSpan
      let inValue = false
      let prefix = 0
      return start

      function start(code: Code): State | undefined {
        const scan = displayMathAt(source, self.now().offset)
        if (!scan) return nok(code)
        if (scan.closed) math = scan
        else if (code === DOLLAR && matchesAt(BLANK_REST, source, scan.contentStart)) {
          // A bare `$$` line stays open to the end, as an unclosed fence does.
          math = { contentStart: scan.contentStart, contentEnd: source.length, end: source.length }
        } else return nok(code)
        effects.enter("mathFlow")
        effects.enter("mathFlowFence")
        effects.enter("mathFlowFenceSequence")
        return opening(code)
      }

      function opening(code: Code): State | undefined {
        if (self.now().offset < math.contentStart) {
          effects.consume(code)
          return opening
        }
        effects.exit("mathFlowFenceSequence")
        effects.exit("mathFlowFence")
        return self.interrupt ? ok(code) : content(code)
      }

      function content(code: Code): State | undefined {
        const atEnd = self.now().offset >= math.contentEnd
        if (code === null || isEol(code) || atEnd) {
          if (inValue) {
            effects.exit("mathFlowValue")
            inValue = false
          }
          if (code === null) return math.contentEnd === source.length ? finish(code) : nok(code)
          if (atEnd) {
            effects.enter("mathFlowFence")
            effects.enter("mathFlowFenceSequence")
            return closing(code)
          }
          effects.enter("lineEnding")
          effects.consume(code)
          effects.exit("lineEnding")
          prefix = 0
          return lineStart
        }
        if (!inValue) {
          effects.enter("mathFlowValue")
          inValue = true
        }
        effects.consume(code)
        return content
      }

      function lineStart(code: Code): State | undefined {
        // The container (quote, list item) ended before the formula closed.
        if (prefix === 0 && self.parser.lazy[self.now().line]) return nok(code)
        if (prefix < indent && isSpace(code)) {
          if (prefix === 0) effects.enter("linePrefix")
          prefix++
          effects.consume(code)
          return lineStart
        }
        if (prefix > 0) effects.exit("linePrefix")
        return content(code)
      }

      function closing(code: Code): State | undefined {
        if (self.now().offset < math.end) {
          effects.consume(code)
          return closing
        }
        effects.exit("mathFlowFenceSequence")
        if (!isSpace(code)) return closed(code)
        effects.enter("whitespace")
        return trailing(code)
      }

      function trailing(code: Code): State | undefined {
        if (isSpace(code)) {
          effects.consume(code)
          return trailing
        }
        effects.exit("whitespace")
        return closed(code)
      }

      function closed(code: Code): State | undefined {
        if (code !== null && !isEol(code)) return nok(code)
        effects.exit("mathFlowFence")
        return finish(code)
      }

      function finish(code: Code): State | undefined {
        effects.exit("mathFlow")
        return ok(code)
      }
    },
  }
}

/** Inline math as a text construct, emitting remark-math's `inlineMath` tokens. */
function inlineMath(sourceOf: () => string, previous?: Construct["previous"]): Construct {
  return {
    name: "chatInlineMath",
    ...(previous ? { previous } : {}),
    tokenize(effects, ok, nok) {
      // eslint-disable-next-line @typescript-eslint/no-this-alias -- micromark passes the tokenizer as `this`
      const self = this
      let math: MathSpan
      let inData = false
      return start

      function start(code: Code): State | undefined {
        const scan = inlineMathAt(sourceOf(), self.now().offset)
        if (!scan?.closed) return nok(code)
        math = scan
        effects.enter("mathText")
        effects.enter("mathTextSequence")
        return opening(code)
      }

      function opening(code: Code): State | undefined {
        if (self.now().offset < math.contentStart) {
          effects.consume(code)
          return opening
        }
        effects.exit("mathTextSequence")
        return content(code)
      }

      function content(code: Code): State | undefined {
        // The paragraph or table cell ended before the closing delimiter.
        if (code === null) return nok(code)
        const atEnd = self.now().offset >= math.contentEnd
        if (inData && (atEnd || isEol(code))) {
          effects.exit("mathTextData")
          inData = false
        }
        if (atEnd) {
          effects.enter("mathTextSequence")
          return closing(code)
        }
        if (isEol(code)) {
          effects.enter("lineEnding")
          effects.consume(code)
          effects.exit("lineEnding")
          return content
        }
        if (!inData) {
          effects.enter("mathTextData")
          inData = true
        }
        effects.consume(code)
        return content
      }

      function closing(code: Code): State | undefined {
        if (self.now().offset < math.end) {
          effects.consume(code)
          return closing
        }
        effects.exit("mathTextSequence")
        effects.exit("mathText")
        return ok(code)
      }
    },
  }
}

/** A `$` continues the run before it unless that one was escaped. */
function startsDollarRun(this: TokenizeContext, code: Code): boolean {
  return code !== DOLLAR || this.events.at(-1)?.[1].type === "characterEscape"
}

interface MathProcessor {
  data(): { micromarkExtensions?: unknown[] }
  parser?: (document: string, file: unknown) => unknown
}

/**
 * remark-math with the chat's delimiters: its tree nodes and their HTML, and
 * this module's syntax in place of its own. The constructs look ahead in the
 * source, so the parser hands it to them for the length of the parse.
 */
export function remarkChatMath(this: unknown): void {
  const processor = this as MathProcessor
  const extensions = (processor.data().micromarkExtensions ??= [])
  const before = extensions.length
  ;(remarkMath as (this: unknown) => void).call(this)
  let source = ""
  const sourceOf = () => source
  const flow = displayMath(sourceOf)
  extensions.splice(before, extensions.length - before, {
    flow: { [DOLLAR]: flow, [BACKSLASH]: flow },
    text: {
      [DOLLAR]: inlineMath(sourceOf, startsDollarRun),
      [BACKSLASH]: inlineMath(sourceOf),
    },
  })
  const parse = processor.parser
  if (!parse) return
  processor.parser = (document, file) => {
    // micromark drops a byte order mark before it counts offsets.
    source = document.charCodeAt(0) === 0xfeff ? document.slice(1) : document
    try {
      return parse(document, file)
    } finally {
      source = ""
    }
  }
}

// ── Streamdown's completion of unfinished Markdown ───────────────────────────

/** The characters `remend` reads as Markdown. */
const SHIELDED = "[]()*_~<>$\\`!-=+"
/**
 * Stand-ins for {@link SHIELDED}: Unicode noncharacters, reserved for a
 * program's own use, so no text a person or model wrote contains them.
 */
const SHIELD_BASE = 0xfdd0
const SHIELD = /[\uFDD0-\uFDDF]/g

function shieldSpan(text: string): string {
  let shielded = ""
  for (const char of text) {
    const index = SHIELDED.indexOf(char)
    shielded += index === -1 ? char : String.fromCharCode(SHIELD_BASE + index)
  }
  return shielded
}

/** Undo {@link shieldMath}. */
export function unshieldMath(text: string): string {
  return text.replace(SHIELD, (char) => SHIELDED[char.charCodeAt(0) - SHIELD_BASE])
}

/**
 * Visit every line that is not inside a code fence. `visit` gets the offset
 * where the line's content starts, past quote and list markers, and returns the
 * offset it read to; the walk goes on at the next line.
 */
function eachProseLine(text: string, visit: (content: number) => number): void {
  let fence: string | undefined
  let at = 0
  while (at < text.length) {
    const content = lineContentAt(text, at)
    if (fence) {
      const run = runLength(text, content, fence[0])
      if (run >= fence.length && matchesAt(BLANK_REST, text, content + run)) fence = undefined
      at = content
    } else {
      fence = fenceAt(text, at)
      at = fence ? content : visit(content)
    }
    const eol = text.indexOf("\n", at)
    at = eol === -1 ? text.length : eol + 1
  }
}

/**
 * Where display math stands in `text`, as `[start, end)` ranges. A formula
 * still missing its closing delimiter reaches to the end: what follows may
 * turn out to belong to it.
 */
export function displayMathRanges(text: string): Array<[start: number, end: number]> {
  const ranges: Array<[number, number]> = []
  if (!text.includes("$$") && !text.includes("\\[")) return ranges
  eachProseLine(text, (content) => {
    const scan = displayMathAt(text, content)
    if (!scan) return content
    const end = scan.closed ? scan.end : text.length
    ranges.push([content, end])
    return end
  })
  return ranges
}

/**
 * `text` with its formulas and escaped brackets hidden from `remend`, which
 * completes unfinished Markdown at the end of a stream. It reads the `[` of
 * `\[` and of `[0, 1)` as an unfinished link and a formula's `a~b` as
 * strikethrough, and rewrites them. Every hidden character is replaced by one
 * stand-in, so {@link unshieldMath} restores the text exactly whatever was
 * hidden; what is hidden only decides what `remend` sees.
 */
export function shieldMath(text: string, math: boolean): string {
  if (!text.includes("\\") && !(math && text.includes("$"))) return text
  let shielded = ""
  let copied = 0
  const hide = (from: number, to: number) => {
    shielded += text.slice(copied, from) + shieldSpan(text.slice(from, to))
    copied = to
  }

  eachProseLine(text, (content) => {
    let at = content
    while (at < text.length && text[at] !== "\n") {
      const char = text[at]
      if (char === "`") {
        const run = runLength(text, at, "`")
        const end = codeSpanEnd(text, at, run)
        at = end === -1 ? at + run : end
        continue
      }
      if (char !== "\\" && !(math && char === "$")) {
        at++
        continue
      }
      const scan = math
        ? ((at === content ? displayMathAt(text, at) : null) ?? inlineMathAt(text, at))
        : null
      if (scan?.closed) {
        hide(at, scan.end)
        at = scan.end
        continue
      }
      if (char === "$") {
        const run = runLength(text, at, "$")
        // `remend` closes an open `$$`, so the delimiter stays in view; a lone
        // `$` may be money and stays as it is.
        if (scan && run >= 2) {
          const end = text.endsWith("$") && !text.endsWith("$$") ? text.length - 1 : text.length
          hide(scan.contentStart, Math.max(scan.contentStart, end))
          return text.length
        }
        at += run
        continue
      }
      if (scan) {
        hide(at, text.length)
        return text.length
      }
      const pair = text[at + 1]
      if (pair !== undefined && "[]()".includes(pair)) hide(at, at + 2)
      at += pair === undefined || pair === "\n" ? 1 : 2
    }
    return at
  })
  return copied === 0 ? text : shielded + text.slice(copied)
}
