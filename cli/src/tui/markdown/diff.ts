/**
 * Render an edit/write tool input as diff lines for the tool card. Pure — reads
 * the well-known field shapes of the file-editing tools and emits add/del/meta
 * lines. Unknown shapes return an empty list (the card falls back to its input
 * summary).
 */
import { pairDelAddLines, parsePatchBody } from "../components/patch-view"
import { highlightLine, paletteCodeTheme, tintAnsi } from "./highlight"
import { highlightCached, themeCodeKey } from "./render-cache"
import type { DiffLine } from "./types"
import type { ThemePalette } from "../theme/palette"

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : undefined
}

/**
 * Strip an `mcp__<server>__` / `plugin__<id>__` namespace to the bare tool name
 * (e.g. `mcp__cognia-tools__edit` → `edit`); returns the name unchanged when it
 * carries no namespace. The cognia builtin edit/write tools arrive namespaced on
 * the ai-sdk path but bare (SDK-native `Edit`/`Write`) on the Anthropic path —
 * stripping here lets the diff predicate + renderer recognise both.
 */
export function bareToolName(toolName: string): string {
  const parts = toolName.split("__")
  return parts.length >= 3 && (parts[0] === "mcp" || parts[0] === "plugin")
    ? parts.slice(2).join("__")
    : toolName
}

/** Running 1-based counters for the old (del) and new (add) sides. */
interface Counters {
  oldNo: number
  newNo: number
}

function addLines(out: DiffLine[], kind: "add" | "del", text: string, c: Counters): void {
  for (const line of text.split("\n")) {
    if (kind === "add") out.push({ kind, text: line, newNo: c.newNo++ })
    else out.push({ kind, text: line, oldNo: c.oldNo++ })
  }
}

const LINE_LCS_CAP = 300
const CONTEXT_RADIUS = 3

/** Line-level LCS diff between `oldText` and `newText`, keeping bounded context
 * around real edits and attaching word-level hot segments (P18). */
function diffStringPair(out: DiffLine[], oldText: string, newText: string, c: Counters): void {
  const a = oldText.split("\n")
  const b = newText.split("\n")
  // Fast common-prefix/suffix trim keeps even large edits fast and exact.
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++
  }

  const rawOps: DiffLine[] = []
  for (let i = 0; i < prefix; i++) {
    rawOps.push({ kind: "context", text: a[i], oldNo: c.oldNo++, newNo: c.newNo++ })
  }

  const midA = a.slice(prefix, a.length - suffix)
  const midB = b.slice(prefix, b.length - suffix)

  if (midA.length === 0 && midB.length === 0) {
    // Identical replacement: still show lines as context.
  } else if (midA.length > LINE_LCS_CAP || midB.length > LINE_LCS_CAP) {
    for (const line of midA) rawOps.push({ kind: "del", text: line, oldNo: c.oldNo++ })
    for (const line of midB) rawOps.push({ kind: "add", text: line, newNo: c.newNo++ })
  } else {
    const m = midA.length
    const n = midB.length
    const cols = n + 1
    const dp = new Uint32Array((m + 1) * cols)
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * cols + j] =
          midA[i] === midB[j]
            ? dp[(i + 1) * cols + (j + 1)] + 1
            : Math.max(dp[(i + 1) * cols + j], dp[i * cols + (j + 1)])
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        rawOps.push({ kind: "context", text: midA[i], oldNo: c.oldNo++, newNo: c.newNo++ })
        i++
        j++
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        rawOps.push({ kind: "del", text: midA[i], oldNo: c.oldNo++ })
        i++
      } else {
        rawOps.push({ kind: "add", text: midB[j], newNo: c.newNo++ })
        j++
      }
    }
    while (i < m) rawOps.push({ kind: "del", text: midA[i++], oldNo: c.oldNo++ })
    while (j < n) rawOps.push({ kind: "add", text: midB[j++], newNo: c.newNo++ })
  }

  for (let i = a.length - suffix; i < a.length; i++) {
    rawOps.push({ kind: "context", text: a[i], oldNo: c.oldNo++, newNo: c.newNo++ })
  }

  pairDelAddLines(rawOps, { requireMixed: true })

  // Collapse long unchanged context runs (> 2 * CONTEXT_RADIUS) while preserving
  // CONTEXT_RADIUS lines around every change.
  const hasChange = rawOps.some((r) => r.kind === "add" || r.kind === "del")
  if (!hasChange || rawOps.length <= CONTEXT_RADIUS * 2 + 2) {
    out.push(...rawOps)
    return
  }
  const keep = new Array<boolean>(rawOps.length).fill(false)
  for (let i = 0; i < rawOps.length; i++) {
    if (rawOps[i].kind === "add" || rawOps[i].kind === "del") {
      for (
        let k = Math.max(0, i - CONTEXT_RADIUS);
        k <= Math.min(rawOps.length - 1, i + CONTEXT_RADIUS);
        k++
      ) {
        keep[k] = true
      }
    }
  }
  let skipped = 0
  for (let i = 0; i < rawOps.length; i++) {
    if (keep[i]) {
      if (skipped > 0) {
        out.push({ kind: "meta", text: `⋯ ${skipped} unchanged line${skipped === 1 ? "" : "s"}` })
        skipped = 0
      }
      out.push(rawOps[i])
    } else {
      skipped++
    }
  }
}

/** Parse an `apply_patch` body (standard unified diff OR Codex `*** Begin Patch` format). */
function parseApplyPatch(body: string, fallbackPath?: string): DiffLine[] {
  const out: DiffLine[] = []
  // Standard unified diff (`diff --git` / `@@ -a,b +c,d @@`) → reuse `parsePatchBody`.
  if (/^(?:diff --git |--- .*\n\+\+\+ )/m.test(body)) {
    const wrapped = /^diff --git /m.test(body)
      ? body
      : `diff --git a/${fallbackPath ?? "patch"} b/${fallbackPath ?? "patch"}\n${body}`
    const parsed = parsePatchBody(wrapped)
    for (const section of parsed.sections) {
      const plus = section.metaLines.find((l) => l.startsWith("+++ "))
      const header = plus
        ? plus.slice(4).replace(/^[ab]\//, "")
        : (section.renameFrom ?? fallbackPath)
      if (header) out.push({ kind: "meta", text: header })
      for (const hunk of section.hunks) {
        if (hunk.header) out.push({ kind: "meta", text: hunk.header })
        for (const row of hunk.rows) {
          out.push({
            kind: row.kind,
            text: row.text,
            ...(row.oldNo !== undefined ? { oldNo: row.oldNo } : {}),
            ...(row.newNo !== undefined ? { newNo: row.newNo } : {}),
            ...(row.segments ? { segments: row.segments } : {}),
          })
        }
      }
    }
    return out
  }

  // Codex / OpenAI `*** Begin Patch` format.
  let oldNo = 1
  let newNo = 1
  const hunkRows: DiffLine[] = []
  const flush = () => {
    if (hunkRows.length === 0) return
    pairDelAddLines(hunkRows, { requireMixed: true })
    out.push(...hunkRows)
    hunkRows.length = 0
  }
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    if (line === "*** Begin Patch" || line === "*** End Patch" || line === "*** End of File") {
      flush()
      continue
    }
    const fileMatch = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(line)
    if (fileMatch) {
      flush()
      oldNo = 1
      newNo = 1
      out.push({ kind: "meta", text: fileMatch[1].trim() })
      continue
    }
    if (line.startsWith("*** Move to: ")) {
      flush()
      out.push({ kind: "meta", text: line.slice("*** Move to: ".length).trim() })
      continue
    }
    if (line.startsWith("@@")) {
      flush()
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (range) {
        oldNo = Number(range[1])
        newNo = Number(range[2])
      }
      out.push({ kind: "meta", text: line })
      continue
    }
    if (line.startsWith("+")) {
      hunkRows.push({ kind: "add", text: line.slice(1), newNo: newNo++ })
    } else if (line.startsWith("-")) {
      hunkRows.push({ kind: "del", text: line.slice(1), oldNo: oldNo++ })
    } else if (line.startsWith(" ")) {
      hunkRows.push({ kind: "context", text: line.slice(1), oldNo: oldNo++, newNo: newNo++ })
    }
  }
  flush()
  return out
}

export function formatEditDiff(toolName: string, input: Record<string, unknown>): DiffLine[] {
  const name = bareToolName(toolName).toLowerCase()
  const out: DiffLine[] = []
  const startLine =
    positiveInt(input.start_line) ??
    positiveInt(input.startLine) ??
    positiveInt(input.line) ??
    positiveInt(input.old_start) ??
    1
  const c: Counters = { oldNo: startLine, newNo: startLine }
  const filePath = diffFilePath(input)

  if (name === "apply_patch") {
    const patchBody =
      str(input.patch) ?? str(input.diff) ?? str(input.input) ?? str(input.content) ?? ""
    if (!patchBody.trim()) return filePath ? [{ kind: "meta", text: filePath }] : []
    return parseApplyPatch(patchBody, filePath)
  }

  if (filePath) out.push({ kind: "meta", text: filePath })

  if (name === "write" || name === "create") {
    const content = str(input.content) ?? str(input.contents) ?? ""
    if (content) addLines(out, "add", content, c)
    return out
  }

  if (name === "multi_edit" || name === "multiedit") {
    const edits = Array.isArray(input.edits) ? input.edits : []
    for (const edit of edits) {
      if (!edit || typeof edit !== "object") continue
      const rec = edit as Record<string, unknown>
      const editStart = positiveInt(rec.start_line) ?? positiveInt(rec.startLine)
      if (editStart !== undefined) {
        c.oldNo = editStart
        c.newNo = editStart
      }
      const oldS = str(rec.old_string) ?? str(rec.oldString)
      const newS = str(rec.new_string) ?? str(rec.newString)
      if (oldS !== undefined && newS !== undefined) diffStringPair(out, oldS, newS, c)
      else {
        if (oldS) addLines(out, "del", oldS, c)
        if (newS) addLines(out, "add", newS, c)
      }
    }
    return out
  }

  // edit / str_replace
  const oldS = str(input.old_string) ?? str(input.oldString)
  const newS = str(input.new_string) ?? str(input.newString)
  if (oldS !== undefined && newS !== undefined && (oldS.length > 0 || newS.length > 0)) {
    diffStringPair(out, oldS, newS, c)
  } else {
    if (oldS) addLines(out, "del", oldS, c)
    if (newS) addLines(out, "add", newS, c)
  }
  return out
}

/** The diff-role colours, supplied by the caller from the active theme. */
export interface DiffColors {
  add: string
  del: string
  context: string
}

/**
 * Pull the edited file's path out of an edit/write/apply_patch tool's input so
 * its extension can drive language inference. Mirrors the field aliases
 * {@link formatEditDiff} reads. Returns undefined when no path-shaped field is present.
 */
export function diffFilePath(input: Record<string, unknown>): string | undefined {
  const direct = str(input.file_path) ?? str(input.filePath) ?? str(input.path)
  if (direct) return direct
  const patchBody = str(input.patch) ?? str(input.diff) ?? str(input.input)
  if (patchBody) {
    const codex = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(patchBody)
    if (codex) return codex[1].trim()
    const unified = /^\+\+\+ (?:b\/)?(.+)$/m.exec(patchBody)
    if (unified && unified[1] !== "/dev/null") return unified[1].trim()
  }
  return undefined
}

/** How many body lines a large diff preview keeps in the transcript card. */
export const DIFF_PREVIEW_TAIL_LINES = 50

export interface TailTruncatedDiff {
  /** Meta lines plus the last `max` body lines — ready to render. */
  lines: DiffLine[]
  /** Body lines dropped from the middle, 0 when nothing was truncated. */
  hidden: number
}

/**
 * Tail-truncate a diff for the transcript card: keep the leading `meta` lines
 * (the file path) plus the LAST `max` add/del lines, and report how many body
 * lines were elided. The tail is kept rather than the head because the end of a
 * large write/edit carries the newest content — the head is reconstructable
 * from the file itself, the tail is not. Renderers draw the `hidden` count as a
 * muted marker row above the kept lines.
 */
export function tailDiffPreview(
  diff: DiffLine[],
  max: number = DIFF_PREVIEW_TAIL_LINES
): TailTruncatedDiff {
  const firstBody = diff.findIndex((l) => l.kind !== "meta")
  const meta = firstBody === -1 ? diff : diff.slice(0, firstBody)
  const body = firstBody === -1 ? [] : diff.slice(firstBody)
  if (body.length <= max) return { lines: diff, hidden: 0 }
  return { lines: [...meta, ...body.slice(-max)], hidden: body.length - max }
}

/** A diff preview window that may also drop lines after it. */
export interface FocusedDiffWindow extends TailTruncatedDiff {
  /** Body lines dropped after the window, 0 when the window reaches the end. */
  after: number
}

/**
 * The preview of a large diff that keeps one body line on screen. `bodyIndex`
 * counts the diff's add/del/context lines, skipping `meta` ones — the order
 * find and `/search` list them in. When the tail preview already shows that
 * line, this is the tail preview; otherwise it is the `max`-line stretch around
 * the line (a third of it above), with the lines dropped on either side counted.
 */
export function focusedDiffPreview(
  diff: DiffLine[],
  bodyIndex: number,
  max: number = DIFF_PREVIEW_TAIL_LINES
): FocusedDiffWindow {
  const tail = { ...tailDiffPreview(diff, max), after: 0 }
  const firstBody = diff.findIndex((l) => l.kind !== "meta")
  if (firstBody === -1 || tail.hidden === 0) return tail
  const body = diff.slice(firstBody)
  let position = -1
  for (let i = 0, seen = 0; i < body.length; i++) {
    if (body[i].kind === "meta") continue
    if (seen++ === bodyIndex) {
      position = i
      break
    }
  }
  if (position === -1 || position >= body.length - max) return tail
  const start = Math.max(0, position - Math.floor(max / 3))
  return {
    lines: [...diff.slice(0, firstBody), ...body.slice(start, start + max)],
    hidden: start,
    after: body.length - start - max,
  }
}

/**
 * Render one {@link DiffLine}'s code text for display:
 *
 * - `meta` (the file-path header) → tinted muted, no highlighting.
 * - No inferable language → tinted with the line's diff-role colour, since that
 *   tint is then the only colour signal on the line.
 * - Language known → the **full syntax highlight**, with no diff-role tint. The
 *   add/del signal moves to the sign column (the coloured marker + gutter that
 *   {@link DiffView} draws), so the highlight is no longer flattened under a
 *   green/red foreground. Returns an ANSI string Ink renders verbatim.
 */
export function highlightDiffText(
  line: DiffLine,
  lang: string | undefined,
  colors: DiffColors,
  palette?: ThemePalette
): string {
  if (line.kind === "meta") return tintAnsi(line.text, colors.context)
  const role = line.kind === "add" ? colors.add : line.kind === "del" ? colors.del : colors.context
  if (!lang) return tintAnsi(line.text, role)
  if (palette) {
    return highlightCached(
      line.text,
      lang,
      paletteCodeTheme(palette),
      themeCodeKey(palette)
    ).replace(/\n+$/, "")
  }
  return highlightLine(line.text, lang)
}
