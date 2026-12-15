/**
 * Parse an already-ANSI-coloured string into styled {@link TerminalSpan}s.
 *
 * The syntax highlighter (`markdown/highlight.ts`, via cli-highlight) and the
 * diff tinter both emit SGR escape sequences, which the Ink card path prints
 * verbatim inside a `<Text>`. The virtualized fullscreen renderer cannot: it
 * measures every row in grapheme cells and sanitizes control sequences out, so
 * an ANSI body reached it as flat, uncoloured text. Converting the escapes into
 * spans up front lets that renderer show the same colours while keeping its
 * width accounting exact.
 *
 * Only foreground colour and the bold / italic / underline attributes are read.
 * Background colour has no place in a transcript row, and anything else in the
 * sequence is dropped rather than guessed at.
 */
import { ANSI_16, rgbToHex, xterm256ToInkColor } from "../theme/color"
import type { TerminalSpan, TerminalStyle } from "./terminal-block"

/** Resolve an SGR basic foreground parameter (30–37, 90–97) to an Ink colour name. */
function basicFgColor(code: number): string | undefined {
  if (code >= 30 && code <= 37) return ANSI_16[code - 30]
  if (code >= 90 && code <= 97) return ANSI_16[code - 90 + 8]
  return undefined
}

/** Resolve an xterm-256 index to a colour Ink accepts. */
export { xterm256ToInkColor as xterm256Color } from "../theme/color"

interface SgrState {
  color?: string
  bold?: boolean
  italic?: boolean
  underline?: boolean
}

/** Apply one SGR sequence's parameters to the running state. */
function applySgr(state: SgrState, params: number[]): SgrState {
  let next: SgrState = { ...state }
  for (let i = 0; i < params.length; i++) {
    const code = params[i]
    const basic = basicFgColor(code)
    if (code === 0) next = {}
    else if (code === 1) next.bold = true
    else if (code === 3) next.italic = true
    else if (code === 4) next.underline = true
    else if (code === 22) delete next.bold
    else if (code === 23) delete next.italic
    else if (code === 24) delete next.underline
    else if (code === 39) delete next.color
    else if (basic) next.color = basic
    else if (code === 38) {
      // Extended foreground: `38;5;<n>` or `38;2;<r>;<g>;<b>`.
      if (params[i + 1] === 5) {
        const resolved = xterm256ToInkColor(params[i + 2] ?? -1)
        if (resolved) next.color = resolved
        i += 2
      } else if (params[i + 1] === 2) {
        next.color = rgbToHex(params[i + 2] ?? 0, params[i + 3] ?? 0, params[i + 4] ?? 0)
        i += 4
      }
    }
  }
  return next
}

const SGR = /\u001b\[([0-9;]*)m/g

/**
 * Split an ANSI string into spans. Text outside any colour sequence carries
 * `fallbackStyle`. A coloured run carries an explicit `color`, which the
 * renderer prefers over the style token. The text emitted here is free of the
 * SGR sequences it consumed, so the block builder measures real cells.
 */
export function ansiToSpans(text: string, fallbackStyle: TerminalStyle = "plain"): TerminalSpan[] {
  if (!text) return []
  const out: TerminalSpan[] = []
  let state: SgrState = {}
  let cursor = 0

  const push = (chunk: string) => {
    if (!chunk) return
    out.push({
      text: chunk,
      style: fallbackStyle,
      ...(state.color ? { color: state.color } : {}),
      ...(state.bold ? { bold: true } : {}),
      ...(state.italic ? { italic: true } : {}),
      ...(state.underline ? { underline: true } : {}),
    })
  }

  SGR.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SGR.exec(text))) {
    push(text.slice(cursor, match.index))
    const params = match[1]
      .split(";")
      .filter((p) => p.length > 0)
      .map((p) => Number(p))
    state = applySgr(state, params.length > 0 ? params : [0])
    cursor = match.index + match[0].length
  }
  push(text.slice(cursor))
  return out
}
