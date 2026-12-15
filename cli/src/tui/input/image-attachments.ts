/** Local image paste recognition and the composer's compact attachment labels. */
import { statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { classifyRef, extractFileRefSpans, extractFileRefs } from "../../agent/attachments/classify"
import { expandTilde } from "../fs-helpers"
import type { InputBuffer, InputEditOp } from "../state/types"
import {
  deleteWordLeft,
  deleteToLineStart,
  deleteToLineEnd,
  insertText,
  insertNewline,
} from "./buffer"

/** Whether `text` starts with a Windows drive (`C:\...`) or UNC (`\\host\...`) path. */
function isWindowsAbsolutePath(text: string): boolean {
  return /^[a-zA-Z]:\\/.test(text) || /^\\\\/.test(text)
}

/** Whether `text` at `index` starts a Windows drive (`C:\...`) or UNC (`\\host\...`) path. */
function isWindowsPathStart(text: string, index: number): boolean {
  return isWindowsAbsolutePath(text.slice(index))
}

// A small shell-word reader, not a shell: nothing is expanded or executed.
// Preserves literal backslashes in Windows drive (`C:\...`) and UNC (`\\...`) paths (P28).
function pathWords(text: string): string[] | null {
  const words: string[] = []
  let word = ""
  let quote = ""
  let started = false
  let windowsPath = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (!started && (ch === "'" || ch === '"')) {
      quote = ch
      started = true
      windowsPath = isWindowsPathStart(text, i + 1)
      continue
    }
    if (!started && !/\s/.test(ch)) {
      windowsPath = isWindowsPathStart(text, i)
    }
    if (ch === "\\" && quote !== "'" && !windowsPath) {
      if (i + 1 === text.length) return null
      word += text[++i]
      started = true
    } else if (quote) {
      if (ch === quote) quote = ""
      else word += ch
    } else if (ch === "'" || ch === '"') {
      quote = ch
      started = true
    } else if (/\s/.test(ch)) {
      if (started) words.push(word)
      word = ""
      started = false
      windowsPath = false
    } else {
      word += ch
      started = true
    }
  }
  if (quote) return null
  if (started) words.push(word)
  return words
}

function serializable(file: string): boolean {
  return !/["\r\n\0]/.test(file)
}

function defaultIsFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

function isPathLikeToken(word: string): boolean {
  return (
    word.startsWith("file:") ||
    word.startsWith("~/") ||
    word.includes("/") ||
    word.includes("\\") ||
    /^[a-zA-Z]:/.test(word)
  )
}

function resolveDroppedWord(word: string, cwd: string): string | null {
  try {
    const local = word.startsWith("file:") ? fileURLToPath(word) : expandTilde(word)
    const absolute = isWindowsAbsolutePath(local) ? local : path.resolve(cwd, local)
    if (!serializable(absolute)) return null
    return absolute
  } catch {
    return null
  }
}

/** Resolve every shell word in `chunk` to an existing local file, or null if any fails. */
function resolveExistingFiles(
  chunk: string,
  cwd: string,
  opts: { requirePathLike?: boolean; isFile?: (p: string) => boolean } = {}
): Array<{ word: string; absolute: string }> | null {
  const trimmed = chunk.trim()
  if (!trimmed) return null
  const words = pathWords(trimmed)
  if (!words?.length) return null
  if (opts.requirePathLike && !words.every(isPathLikeToken)) return null
  const isFile = opts.isFile ?? defaultIsFile
  const resolved: Array<{ word: string; absolute: string }> = []
  for (const word of words) {
    const absolute = resolveDroppedWord(word, cwd)
    if (!absolute || !isFile(absolute)) return null
    resolved.push({ word, absolute })
  }
  return resolved
}

export interface DroppedPathsResult {
  images: string[]
  /** Formatted `@<path>` / `@"<path with spaces>"` refs for existing non-image files. */
  fileRefs: string[]
}

/**
 * Classify a pasted/dragged chunk of paths into existing local images vs
 * existing non-image files (P28). Returns `null` unless EVERY token resolves
 * to an existing local file (so ordinary pasted prose is never hijacked).
 */
export function classifyDroppedPaths(
  chunk: string,
  cwd: string,
  isFile: (p: string) => boolean = defaultIsFile
): DroppedPathsResult | null {
  // Require each token to look like a path (contains a separator, `file:`, or `~/`),
  // so pasting a single word like `README` that happens to match a file isn't hijacked.
  const entries = resolveExistingFiles(chunk, cwd, { requirePathLike: true, isFile })
  if (!entries) return null
  const images: string[] = []
  const fileRefs: string[] = []
  for (const { word, absolute } of entries) {
    if (classifyRef(absolute) === "image") {
      images.push(absolute)
    } else {
      const display = path.isAbsolute(word) || isWindowsAbsolutePath(word) ? absolute : word
      fileRefs.push(/\s/.test(display) ? `@"${display}"` : `@${display}`)
    }
  }
  return { images, fileRefs }
}

/** Accept a paste only when every shell word names an existing local image. */
export function pastedImagePaths(chunk: string, cwd: string): string[] | null {
  const entries = resolveExistingFiles(chunk, cwd)
  if (!entries) return null
  const paths: string[] = []
  for (const { absolute } of entries) {
    if (classifyRef(absolute) !== "image") return null
    paths.push(absolute)
  }
  return paths
}

export interface ImagePlaceholder {
  label: string
  path: string
  start: number
  end: number
}

/** Offsets are logical UTF-16 buffer offsets, matching the input buffer cursor. */
export function imagePlaceholderAt(
  text: string,
  col: number,
  pastes: Record<string, string>
): ImagePlaceholder | undefined {
  for (const match of text.matchAll(/\[Image \d+\]/g)) {
    const start = match.index
    const end = start + match[0].length
    if (col < start || col >= end) continue
    const stored = pastes[match[0]]
    if (!stored) return undefined
    const refs = extractFileRefs(stored)
    if (refs.length !== 1 || classifyRef(refs[0]) !== "image") return undefined
    return { label: match[0], path: refs[0], start, end }
  }
  return undefined
}

/** Return only new mapping entries; callers merge them into the shared paste map. */
export function createImagePaste(
  paths: string[],
  pastes: Record<string, string>,
  currentText: string
): { text: string; pastes: Record<string, string> } {
  const added: Record<string, string> = {}
  const labels: string[] = []
  let seq = 1
  for (const file of paths) {
    if (!serializable(file)) throw new Error("Image path cannot be represented as an attachment")
    let label = `[Image ${seq}]`
    while (label in pastes || label in added || currentText.includes(label)) {
      label = `[Image ${++seq}]`
    }
    added[label] = `@"${file}"`
    labels.push(label)
    seq++
  }
  return { text: labels.join(" "), pastes: added }
}

/**
 * Compact explicit image refs for history and transcripts, including missing
 * files. Uses the attachment parser's own spans over the whole text, so a label
 * appears exactly where the sender will attach an image: an `@` glued to the
 * preceding word is ordinary text there, and stays text here.
 */
export function collapseImageRefs(
  text: string,
  pastes: Record<string, string> = {}
): { text: string; pastes: Record<string, string> } {
  const combined = { ...pastes }
  let compact = ""
  let last = 0
  for (const { ref, start, end } of extractFileRefSpans(text)) {
    if (classifyRef(ref) !== "image" || !serializable(ref)) continue
    const added = createImagePaste([ref], combined, text)
    // Keep the original spelling for exact submit/history round trips.
    combined[added.text] = text.slice(start, end)
    compact += text.slice(last, start) + added.text
    last = end
  }
  return { text: compact + text.slice(last), pastes: combined }
}

/** The ref a placeholder payload consists of, when it is exactly one file ref. */
function wholeFileRef(payload: string): string | undefined {
  const spans = extractFileRefSpans(payload)
  return spans.length === 1 && spans[0].start === 0 && spans[0].end === payload.length
    ? spans[0].ref
    : undefined
}

/** Whether `text` still parses `ref` as exactly the span `[start, start + length)`. */
function refParsesAt(text: string, start: number, length: number, ref: string): boolean {
  return extractFileRefSpans(text).some(
    (span) => span.start === start && span.end === start + length && span.ref === ref
  )
}

/**
 * Expand only placeholders present in the draft, never placeholders inside their
 * payloads. An attachment placeholder (a payload that is exactly one file ref)
 * must still parse as that ref once expanded: a label typed straight after a
 * word, as in "请分析[Image 1]" or "see[Image 1]", would otherwise expand to an
 * `@` the attachment parser reads as part of an email or identifier, and the
 * model would get no file. In that case one space separates the ref from its
 * neighbour, decided by the same parser the sender uses.
 */
export function expandComposerPastes(raw: string, pastes: Record<string, string>): string {
  const keys = Object.keys(pastes)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  if (!keys.length) return raw
  const pattern = keys.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
  const matches = [...raw.matchAll(new RegExp(pattern, "g"))]
  let out = ""
  let last = 0
  matches.forEach((match, i) => {
    out += raw.slice(last, match.index)
    last = match.index + match[0].length
    const payload = pastes[match[0]]
    const ref = wholeFileRef(payload)
    if (ref === undefined) {
      out += payload
      return
    }
    const before = out.slice(-1)
    if (before && !refParsesAt(before + payload, 1, payload.length, ref)) out += " "
    out += payload
    // A bare `@name.png` runs to the next whitespace, so a word right behind it
    // would be read as part of its extension.
    const next = matches[i + 1]
    const following = next?.index === last ? pastes[next[0]] : raw.slice(last, next?.index)
    const word = /^\S*/.exec(following)![0]
    if (word && !refParsesAt(payload + word, 0, payload.length, ref)) out += " "
  })
  return out + raw.slice(last)
}

/** Match any live composer placeholder (`[Image N]` OR `[Pasted text #N]`, P29)
 * covering UTF-16 offset `col`. */
export function pastePlaceholderAt(
  text: string,
  col: number,
  pastes: Record<string, string>
): { label: string; start: number; end: number } | undefined {
  if (col < 0) return undefined
  const keys = Object.keys(pastes).filter(Boolean)
  if (keys.length === 0) return undefined
  for (const label of keys) {
    let at = text.indexOf(label)
    while (at !== -1) {
      const end = at + label.length
      if (col >= at && col < end) return { label, start: at, end }
      at = text.indexOf(label, at + 1)
    }
  }
  return undefined
}

/** Keep any attachment or large-paste placeholder (`[Image N]` / `[Pasted text #N]`)
 * intact during editing, navigation and deletion (P29). */
export function atomicImageEdit(
  buffer: InputBuffer,
  edit: InputEditOp,
  pastes: Record<string, string>
): InputBuffer | undefined {
  const line = buffer.lines[buffer.cursorRow]
  const col = buffer.cursorCol
  const interior = pastePlaceholderAt(line, col, pastes)
  if (interior && col > interior.start) {
    if (edit.op === "insert" || edit.op === "newline") {
      const cursorCol = col - interior.start < interior.end - col ? interior.start : interior.end
      const snapped = { ...buffer, cursorCol }
      return edit.op === "insert" ? insertText(snapped, edit.text) : insertNewline(snapped)
    }
    if (edit.op === "kill-to-start")
      return deleteToLineStart({ ...buffer, cursorCol: interior.end })
    if (edit.op === "kill-to-end") return deleteToLineEnd({ ...buffer, cursorCol: interior.start })
  }
  if (edit.op === "move") {
    const backwards = edit.dir === "left" || edit.dir === "word-left"
    const forwards = edit.dir === "right" || edit.dir === "word-right"
    if (!backwards && !forwards) return undefined
    const target = pastePlaceholderAt(line, backwards ? col - 1 : col, pastes)
    return target ? { ...buffer, cursorCol: backwards ? target.start : target.end } : undefined
  }
  if (edit.op !== "backspace" && edit.op !== "delete-word") return undefined
  const target = pastePlaceholderAt(line, col - 1, pastes)
  let start = target?.start
  let end = target?.end
  if (!target && edit.op === "delete-word") {
    const ordinary = deleteWordLeft(buffer)
    if (ordinary.cursorRow !== buffer.cursorRow) return undefined
    const hit = pastePlaceholderAt(line, ordinary.cursorCol, pastes)
    if (!hit) return undefined
    start = hit.start
    end = col
  }
  if (start === undefined || end === undefined) return undefined
  const lines = [...buffer.lines]
  lines[buffer.cursorRow] = line.slice(0, start) + line.slice(Math.max(col, end))
  return { ...buffer, lines, cursorCol: start }
}

/** A live `[Image N]` attachment in the draft, in reading order. */
export interface ImageAttachment {
  /** The `[Image N]` placeholder label (also the paste-map key). */
  label: string
  /** Resolved image path from the paste map. */
  path: string
  /** Logical buffer row of the label's first occurrence. */
  row: number
}

/**
 * List every live image attachment in the draft — labels that appear in the
 * buffer AND resolve (via the paste map) to a single image ref. A label typed
 * by hand, or one whose paste-map entry is gone, is plain text rather than an
 * attachment. Duplicate label occurrences collapse to the first.
 */
export function listImageAttachments(
  lines: string[],
  pastes: Record<string, string>
): ImageAttachment[] {
  const seen = new Set<string>()
  const out: ImageAttachment[] = []
  lines.forEach((line, row) => {
    for (const match of line.matchAll(/\[Image \d+\]/g)) {
      const label = match[0]
      if (seen.has(label)) continue
      const stored = pastes[label]
      if (!stored) continue
      const refs = extractFileRefs(stored)
      if (refs.length !== 1 || classifyRef(refs[0]) !== "image") continue
      seen.add(label)
      out.push({ label, path: refs[0], row })
    }
  })
  return out
}

/** Removed label span within one line, in the line's original columns. */
interface RemovedSpan {
  start: number
  end: number
}

/**
 * Strip the matching labels (plus one adjoining space) from a single line.
 * A trailing space is preferred ("a [Image 1] b" → "a b"); a leading space is
 * eaten only when the label is at end-of-line ("x [Image 1]" → "x").
 */
function stripImageLabels(line: string, pattern: RegExp): { text: string; removed: RemovedSpan[] } {
  const removed: RemovedSpan[] = []
  let out = ""
  let last = 0
  for (const m of line.matchAll(pattern)) {
    const start = m.index
    let end = start + m[0].length
    let head = start
    if (line[end] === " ") {
      end += 1
    } else if (start > last && line[start - 1] === " ") {
      head = start - 1
    }
    out += line.slice(last, head)
    removed.push({ start: head, end })
    last = end
  }
  out += line.slice(last)
  return { text: out, removed }
}

/** Map a cursor column onto the stripped line, clamped to its new length. */
function colAfterRemoval(col: number, removed: RemovedSpan[], lineLength: number): number {
  let shift = 0
  for (const r of removed) {
    if (r.end <= col) {
      shift += r.end - r.start
      continue
    }
    // Inside a removed span → land where the label started.
    if (r.start < col) return Math.max(0, Math.min(lineLength, r.start - shift))
    break
  }
  return Math.max(0, Math.min(lineLength, col - shift))
}

/**
 * Remove whole `[Image N]` placeholders from the draft — the bulk remove
 * behind the `/images` panel. Lines left holding nothing but whitespace
 * collapse entirely; the cursor is remapped onto the shortened line. The
 * paste map is intentionally untouched: the reducer pushes the previous
 * buffer onto the undo stack first, and a restore still resolves the labels
 * because their entries were never dropped. Returns undefined when none of
 * `labels` resolves to a live image attachment.
 */
export function removeImagePlaceholders(
  buffer: InputBuffer,
  labels: string[],
  pastes: Record<string, string>
): InputBuffer | undefined {
  const targets = new Set(
    labels.filter((label) => {
      const stored = pastes[label]
      if (!stored) return false
      const refs = extractFileRefs(stored)
      return refs.length === 1 && classifyRef(refs[0]) === "image"
    })
  )
  if (!targets.size) return undefined
  const pattern = new RegExp(
    [...targets].map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    "g"
  )

  const lines: string[] = []
  const droppedRows: number[] = []
  let cursorSpans: RemovedSpan[] = []
  let changed = false
  buffer.lines.forEach((line, row) => {
    const { text, removed } = stripImageLabels(line, pattern)
    if (!removed.length) {
      lines.push(text)
      return
    }
    changed = true
    if (text.trim() === "" && buffer.lines.length - droppedRows.length > 1) {
      droppedRows.push(row)
      return
    }
    if (row === buffer.cursorRow) cursorSpans = removed
    lines.push(text)
  })
  if (!changed) return undefined

  let cursorRow = buffer.cursorRow
  let cursorCol = buffer.cursorCol
  if (droppedRows.includes(cursorRow)) {
    // Land at the start of whatever row slid into the dropped position.
    cursorRow = Math.min(cursorRow, lines.length - 1)
    cursorCol = 0
  } else {
    cursorRow -= droppedRows.filter((r) => r < cursorRow).length
    cursorCol = colAfterRemoval(cursorCol, cursorSpans, lines[cursorRow].length)
  }
  return { ...buffer, lines, cursorRow, cursorCol }
}

/** The composer commands that manage the draft's image attachments. */
export const ATTACHMENT_COMMANDS = ["images", "attachments"] as const

const ATTACHMENT_COMMAND_LINE = new RegExp(`^/(?:${ATTACHMENT_COMMANDS.join("|")})(?=\\s|$)\\s*`)

/**
 * Split `/images <draft>` into the command and the draft it manages. A slash
 * command needs the composer to itself, so `/images` is typed in front of the
 * draft whose attachments it opens; the draft must survive the submit.
 */
export function splitAttachmentCommand(raw: string): { command: string; draft: string } | null {
  const match = ATTACHMENT_COMMAND_LINE.exec(raw)
  if (!match) return null
  return { command: match[0].trim(), draft: raw.slice(match[0].length) }
}
