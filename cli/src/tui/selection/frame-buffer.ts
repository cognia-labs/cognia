/**
 * Capture of the frame Ink last committed to the terminal.
 *
 * In-app text selection needs to answer "what character is at row 12, column
 * 40?" — and Ink has no such API: it renders a React tree straight to an escape-
 * laden string and writes it to `stdout`. So we tap the write. {@link createFrameBuffer}
 * wraps the real stdout in a delegating proxy that Ink is handed via
 * `render(node, { stdout })`; every write still reaches the terminal untouched,
 * but the ones carrying displayable content are remembered as the current frame.
 *
 * Two writers share that stream, so the tap has to tell them apart:
 *   • Ink's committed frames — text, possibly prefixed by `log-update`'s erase run
 *   • the App's terminal chrome — alt-screen switches, mouse tracking, the window
 *     title, an OSC 52 clipboard write, synchronized-update markers
 * The second group is pure control traffic ({@link isControlOnly}) and is passed
 * through without disturbing the stored frame.
 *
 * The proxy delegates every other property to the real stream (`columns`,
 * `rows`, `on("resize")`, `isTTY`, …) and keeps its prototype chain, so Ink's
 * `stdout instanceof Stream` check and its resize handling behave exactly as
 * they do against the bare `process.stdout`.
 *
 * Supports both full-frame writes and Ink 7's `incrementalRendering: true`
 * output (`log-update.js`: `returnPrefix`, `eraseLines` shrink, `CSI n A/B`,
 * `CSI E` cursorNextLine, `CSI 1G` + text + `CSI K` eraseEndLine, and
 * `buildCursorSuffix` parked cursor).
 */
import {
  isControlOnly,
  stripAnsi,
  stripLeadingCursorControls,
  stripTrailingCursorControls,
} from "./ansi-columns"

/** The slice of a writable stream this module needs (test seam: a plain object
 * with a `write` is enough). */
export interface FrameStream {
  write: (data: string) => unknown
}

/** Dirty row set reported to `onFrame` subscribers (`"all"` for full repaints). */
export type FrameDirtyRows = ReadonlySet<number> | "all"

export interface FrameBufferOptions {
  /** Rewrite Ink output right before writing to the real terminal stream
   * (e.g. substituting `<Static>` graphics sentinels with Kitty/iTerm2 escapes). */
  rewriteOutput?: (data: string) => string
  /** Strip internal sentinels from captured frames so selection sees clean text. */
  sanitizeCapture?: (data: string) => string
}

export interface FrameBuffer {
  /** The stream to hand to Ink's `render(node, { stdout })`. */
  stdout: NodeJS.WriteStream
  /** Styled lines of the last committed frame, top row first. Empty until Ink
   * commits its first frame. */
  frame(): readonly string[]
  /** {@link frame} with every escape sequence stripped — the text the user sees,
   * and the text a selection copies. */
  plain(): readonly string[]
  /** Write straight to the underlying stream, bypassing the tap. Used for the
   * selection's and graphics overlay's imperative repaints. */
  raw: (data: string) => void
  /** Subscribe to "a frame was just committed". Receives the set of screen rows
   * touched by this commit (`"all"` for full-frame writes). Returns an unsubscribe. */
  onFrame: (cb: (dirtyRows: FrameDirtyRows) => void) => () => void
}

/**
 * Wrap `base` so Ink's committed frames are captured on the way to the terminal.
 * The returned {@link FrameBuffer.stdout} is a drop-in replacement for the stream
 * it wraps.
 */
/**
 * Apply an Ink 7 incremental-rendering chunk (`log-update.js`) to an existing
 * row-level virtual screen so `incrementalRendering: true` preserves accurate
 * selection coordinates and copied text:
 * - `CSI n E` (`cursorNextLine`): advances down unchanged rows.
 * - `CSI 1G` (`cursorTo(0)`): starts rewriting the current row from col 0.
 * - `CSI 0K` / `CSI K` (`eraseEndLine` emitted AFTER row text): preserves text
 *   written on the row (terminal clears stale suffix past end of new text).
 * - `CSI 2K` (`eraseLine`, from `eraseLines` shrink): erases row and trims
 *   shrunk trailing rows at the bottom of the screen.
 * - Tracks parked cursor row across commits so `returnPrefix` (`CSI k B`) aligns.
 */
const INC_CSI_RE = /\x1b\[([0-9;]*)([ABEGHJKf])|\r|\n/g

function isIncrementalChunk(data: string, prevRowCount: number): boolean {
  if (prevRowCount <= 0) return false
  // Full screen clear is always a full-frame replace.
  if (/\x1b\[[23]J/.test(data)) return false
  // Ink 7 incremental chunks skip unchanged lines with `CSI E` (`cursorNextLine`)
  // or rewrite individual lines with `CSI G` + `CSI K` (`eraseEndLine`).
  const stripped = stripTrailingCursorControls(stripLeadingCursorControls(data))
  if (/\x1b\[[0-9;]*[ABEHf]/.test(stripped)) return true
  if (/\x1b\[[0-9]*G[^\n]*\x1b\[0?K/.test(data)) return true
  // Single-line patch ending with `CSI n B` or targeting a mid-frame row.
  const hasTrailingDown = /\x1b\[[0-9]*B(?:\x1b\[\?2026l|\x1b\[\?25h)*$/.test(data)
  if (hasTrailingDown) return true
  const posMatch = /\x1b\[(\d+);(\d+)[Hf]/.exec(data)
  if (posMatch && Number(posMatch[1]) > 1) return true
  return false
}

function applyIncrementalUpdate(
  prev: string[],
  data: string,
  startRow: number
): { lines: string[]; dirty: Set<number> | "all"; endRow: number } {
  const screen = [...prev]
  const dirty = new Set<number>()
  let fullDirty = false
  let row = Math.max(0, Math.min(startRow, Math.max(0, screen.length - 1)))
  let rowFreshlyCleared = false
  let maxTouchedRow = -1
  let erasedFromBottom = false
  let pos = 0

  // Strip sync-output wrappers (`CSI ?2026h` / `CSI ?2026l`) and cursor-hide/show.
  const cleaned = data.replace(/\x1b\[\?(?:2026|25)[hl]/g, "")
  INC_CSI_RE.lastIndex = 0
  let match: RegExpExecArray | null

  const writeTextAtRow = (segment: string) => {
    if (!segment) return
    while (screen.length <= row) screen.push("")
    screen[row] = rowFreshlyCleared ? segment : (screen[row] ?? "") + segment
    rowFreshlyCleared = false
    dirty.add(row)
    if (row > maxTouchedRow) maxTouchedRow = row
  }

  while ((match = INC_CSI_RE.exec(cleaned)) !== null) {
    if (match.index > pos) {
      writeTextAtRow(cleaned.slice(pos, match.index))
    }
    pos = match.index + match[0].length
    const token = match[0]
    if (token === "\r") {
      if (row < screen.length && cleaned.slice(pos).search(/^[^\r\n\x1b]|\x1b\[[0-9;]*m/) === 0) {
        screen[row] = ""
        rowFreshlyCleared = true
        dirty.add(row)
      }
      continue
    }
    if (token === "\n") {
      if (row > maxTouchedRow) maxTouchedRow = row
      row += 1
      rowFreshlyCleared = false
      continue
    }
    const params = match[1] ?? ""
    const cmd = match[2]
    const n = Number(params.split(";")[0] || "1") || 1
    if (cmd === "A") {
      row = Math.max(0, row - n)
      rowFreshlyCleared = false
    } else if (cmd === "B") {
      row += n
      rowFreshlyCleared = false
    } else if (cmd === "E") {
      // Ink 7 `ansiEscapes.cursorNextLine`: skips unchanged line `row` and moves
      // cursor to column 0 of `row + n`.
      if (row > maxTouchedRow) maxTouchedRow = row
      row += n
      rowFreshlyCleared = false
    } else if (cmd === "H" || cmd === "f") {
      const r = Number(params.split(";")[0] || "1") || 1
      row = Math.max(0, r - 1)
      rowFreshlyCleared = false
    } else if (cmd === "G") {
      // `CSI 1G` (`cursorTo(0)`) precedes an overwritten line; clear only when
      // printable/SGR content or `CSI 2K` follows (not in trailing cursor suffix).
      if (n <= 1) {
        const rest = cleaned.slice(pos)
        if (rest.length > 0 && !/^(?:\x1b\[[0-9;]*[ABEGHJKf])*$/.test(rest)) {
          if (row < screen.length) screen[row] = ""
          rowFreshlyCleared = true
          dirty.add(row)
        }
      }
    } else if (cmd === "K") {
      // `CSI 2K` erases the entire line (used by `ansiEscapes.eraseLines` when
      // shrinking). `CSI K` / `CSI 0K` is `eraseEndLine` emitted AFTER Ink writes
      // `nextLines[i]` — it clears stale terminal columns past the end of the new
      // line, so our already-replaced `screen[row]` MUST be preserved!
      if (params === "2") {
        if (row < screen.length) {
          screen[row] = ""
          dirty.add(row)
          if (row === screen.length - 1) erasedFromBottom = true
        }
        rowFreshlyCleared = true
      } else if (params === "" || params === "0") {
        // When `CSI K` arrives on an untouched row (no preceding text written
        // since cursorTo(0)), clear the row; otherwise keep the written text.
        if (rowFreshlyCleared && row < screen.length) {
          screen[row] = ""
          dirty.add(row)
        }
        if (row > maxTouchedRow) maxTouchedRow = row
      }
    } else if (cmd === "J") {
      if (params === "2" || params === "3") {
        screen.length = 0
        row = 0
        fullDirty = true
      } else {
        for (let r = row; r < screen.length; r++) dirty.add(r)
        screen.splice(row)
      }
    }
  }
  if (pos < cleaned.length) {
    writeTextAtRow(cleaned.slice(pos))
  }
  // When `eraseLines` shrank the frame from the bottom, drop the trailing empty
  // rows past the last row Ink actually rendered or stepped over.
  if (erasedFromBottom && maxTouchedRow >= 0 && screen.length > maxTouchedRow + 1) {
    while (screen.length > maxTouchedRow + 1 && screen[screen.length - 1] === "") {
      dirty.add(screen.length - 1)
      screen.pop()
    }
  }
  return {
    lines: screen,
    dirty: fullDirty ? "all" : dirty,
    endRow: Math.max(0, Math.min(row, Math.max(0, screen.length - 1))),
  }
}

export function createFrameBuffer(base: FrameStream, opts?: FrameBufferOptions): FrameBuffer {
  let styled: string[] = []
  let plainLines: string[] = []
  let cursorRow = 0
  const listeners = new Set<(dirtyRows: FrameDirtyRows) => void>()

  const raw = (data: string): void => void base.write(data)

  const capture = (data: string): void => {
    const sanitized = opts?.sanitizeCapture ? opts.sanitizeCapture(data) : data
    // Control-only traffic (mouse toggles, title, OSC 52) leaves the frame alone.
    if (isControlOnly(sanitized)) return
    let dirty: FrameDirtyRows = "all"
    if (isIncrementalChunk(sanitized, styled.length)) {
      const updated = applyIncrementalUpdate(styled, sanitized, cursorRow)
      styled = updated.lines
      cursorRow = updated.endRow
      dirty = updated.dirty
    } else {
      // Full-frame commit: drop leading/trailing cursor transition traffic.
      const body = stripTrailingCursorControls(stripLeadingCursorControls(sanitized))
      styled = body.split("\n")
      // Check if Ink parked the cursor up from the bottom in the trailing suffix.
      const tail = sanitized.slice(sanitized.lastIndexOf(body) + body.length)
      const upMatch = /\x1b\[(\d*)A/.exec(tail)
      const up = upMatch ? Number(upMatch[1] || "1") || 1 : 0
      cursorRow = Math.max(0, styled.length - 1 - up)
      dirty = "all"
    }
    if (dirty === "all") {
      plainLines = styled.map(stripAnsi)
    } else {
      if (plainLines.length !== styled.length) {
        plainLines.length = styled.length
      }
      for (const row of dirty) {
        if (row >= 0 && row < styled.length) {
          plainLines[row] = stripAnsi(styled[row]!)
        }
      }
      for (let i = 0; i < plainLines.length; i += 1) {
        if (plainLines[i] === undefined) plainLines[i] = stripAnsi(styled[i]!)
      }
    }
    for (const cb of listeners) cb(dirty)
  }

  const write = (data: string, ...rest: unknown[]): boolean => {
    const wire = typeof data === "string" && opts?.rewriteOutput ? opts.rewriteOutput(data) : data
    const result = (base.write as (...args: unknown[]) => unknown)(wire, ...rest)
    // Capture AFTER forwarding so the terminal never waits on our bookkeeping,
    // and a throw in a listener can't swallow the frame itself.
    if (typeof data === "string") capture(data)
    return result !== false
  }

  // Bound-method cache: a Proxy `get` must return functions bound to the real
  // stream (EventEmitter/tty internals read own properties off `this`), and Ink
  // registers then removes a resize listener, so the method identity has to be
  // stable across gets.
  const bound = new Map<string | symbol, unknown>()
  const stdout = new Proxy(base as unknown as NodeJS.WriteStream, {
    get(target, prop) {
      if (prop === "write") return write
      // Read with `target` as the receiver, not the proxy, so accessor
      // properties (`columns`, `rows`) see the real stream's internals.
      const value = Reflect.get(target, prop, target)
      if (typeof value !== "function") return value
      if (!bound.has(prop)) bound.set(prop, value.bind(target))
      return bound.get(prop)
    },
  })

  return {
    stdout,
    frame: () => styled,
    plain: () => plainLines,
    raw,
    onFrame: (cb) => {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
  }
}
