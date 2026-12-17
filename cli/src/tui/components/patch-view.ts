/**
 * GitHub-style renderer for unified git patches. Parses `git diff` output into
 * sections/hunks, computes intra-line (word) diffs for paired deletions and
 * additions, and lays the result out as styled {@link TerminalLine}s — either
 * GitHub's default *unified* column or a *split* side-by-side view.
 *
 * Rendering contract mirrors GitHub: dual old/new line-number gutters, a sign
 * column carrying the add/del colour, syntax-highlighted code (whole-hunk
 * highlight so multi-line constructs colour correctly), emphasised changed
 * tokens, a section header with the file status, and hunk separator bars. When
 * the theme palette uses hex/rgb colours the changed rows also get a subtle
 * tinted background derived from the diff role colour; ANSI-name palettes fall
 * back to bold+underline emphasis (a background cannot be derived from a colour
 * keyword).
 *
 * Pure and Ink-free so the parse/layout is unit-tested without rendering.
 */
import { LruCache } from "@cognia/primitives/lru-cache"
import {
  DIFF_BUDGET_MS,
  FIRST_PAINT_MS,
  alignDiffRows,
  diffBudget,
  markMoves,
  pairDelAddLines,
} from "./diff-engine"
export { diffSegments, pairDelAddLines } from "./diff-engine"
import { terminalFileHref } from "../runtime/editor"
import { isNoColorEnv } from "../theme/resolve"
import { shikiLines } from "../markdown/shiki-terminal"
import { highlightBlockLines, paletteCodeTheme } from "../markdown/highlight"
import type { DiffLine, PatchSegment } from "../markdown/types"
import { ansiToSpans } from "../render/ansi-spans"
import {
  sanitizeTerminalText,
  terminalStringWidth,
  wrapTerminalSpans,
  type TerminalLine,
  type TerminalSpan,
} from "../render/terminal-block"
import type { ThemePalette } from "../theme/palette"

export type { PatchSegment }

export type PatchLayout = "unified" | "split"

/** One labelled patch body; the label becomes a chip on the section header. */
export interface PatchSectionInput {
  label?: string
  body: string
  pathLabel?: string
  /** Validated by the Git inventory. Never derived from patch metadata. */
  localPath?: string
  /** Only worktree coordinates can be opened at a specific line. */
  lineLinks?: boolean
}

interface LogicalRow {
  text: string
  line: number
  /** Offsets in the case-folded text where each continuation starts. */
  wraps?: number[]
}

export interface PreparedPatch {
  lines: TerminalLine[]
  /** Indices into `lines` where hunk separator rows sit, for [/] navigation. */
  hunkRows: number[]
  /** Patch-order text mapped to its first visual row. Independent of wrapping
   * and kept in source order even when both sides share a split row. */
  logicalRows: LogicalRow[]
  splitUnavailable: boolean
}

export interface PatchViewOptions {
  /** Terminal cells available to the patch pane (inside borders/padding). */
  width: number
  layout: PatchLayout
  /** highlight.js language id inferred from the file path. */
  lang?: string
  /** Active theme palette; undefined yields the classic ANSI look. */
  palette?: ThemePalette
  translate: (key: string, params?: Record<string, string | number>) => string
}

export type PatchRow = DiffLine

export interface PatchHunk {
  /** The literal `@@ -a,b +c,d @@` range text. */
  header: string
  /** The trailing context (usually the enclosing function name). */
  context: string
  rows: PatchRow[]
  pairs?: Map<PatchRow, PatchRow>
}

export interface ParsedPatchSection {
  status: "modified" | "added" | "deleted" | "renamed" | "binary" | "mode"
  renameFrom?: string
  modeChange?: { from: string; to: string }
  /** Count of folded binary-patch payload lines (literal/delta bodies). */
  binaryPayloadLines: number
  /** Metadata lines worth surfacing verbatim when nothing else explains them. */
  metaLines: string[]
  hunks: PatchHunk[]
  /** Non-patch lines found inside the section, recorded at the position they
   * appeared (`afterHunks` = how many hunks preceded them) so they render in
   * place rather than being moved to the end of the file. */
  orphans: { line: string; afterHunks: number }[]
}

export interface ParsedPatchBody {
  /** Text before the first `diff --git` header (notes, malformed bodies). */
  preamble: string[]
  sections: ParsedPatchSection[]
}

const SECTION_RE = /^diff --(?:git|cc|combined) /
const HUNK_RE = /^(@{2,}) ((?:-\d+(?:,\d+)? )+\+\d+(?:,\d+)?) \1 ?(.*)$/

/** Parse the `@@ -a,b +c,d @@`-family header into range counts. */
function parseHunkHeader(line: string): {
  header: string
  context: string
  columns: number
  oldCount: number
  newCount: number
  newStart: number
  oldStart: number
} | null {
  const match = HUNK_RE.exec(line)
  if (!match) return null
  const ranges = match[2].trim().split(" ")
  const minus = ranges.filter((r) => r.startsWith("-")).map((r) => r.slice(1).split(","))
  const plus = ranges
    .find((r) => r.startsWith("+"))
    ?.slice(1)
    .split(",")
  if (!minus.length || !plus) return null
  return {
    header: match[0].slice(0, match[0].length - (match[3] ? match[3].length + 1 : 0)).trimEnd(),
    context: match[3] ?? "",
    columns: match[1].length - 1,
    oldStart: Number(minus[0][0]),
    oldCount: Number(minus[0][1] ?? "1"),
    newStart: Number(plus[0]),
    newCount: Number(plus[1] ?? "1"),
  }
}

const META_RES: Array<{ re: RegExp; apply: (m: RegExpExecArray, s: ParsedPatchSection) => void }> =
  [
    {
      re: /^new file mode (\d+)/,
      apply: (_m, s) => {
        s.status = "added"
      },
    },
    {
      re: /^deleted file mode (\d+)/,
      apply: (_m, s) => {
        s.status = "deleted"
      },
    },
    {
      re: /^old mode (\d+)/,
      apply: (m, s) => {
        s.modeChange = { from: m[1], to: s.modeChange?.to ?? "" }
        if (s.status === "modified") s.status = "mode"
      },
    },
    {
      re: /^new mode (\d+)/,
      apply: (m, s) => {
        s.modeChange = { from: s.modeChange?.from ?? "", to: m[1] }
        if (s.status === "modified") s.status = "mode"
      },
    },
    {
      re: /^rename from (.+)/,
      apply: (m, s) => {
        s.status = "renamed"
        s.renameFrom = m[1]
      },
    },
    {
      re: /^rename to (.+)/,
      apply: (_m, s) => {
        if (s.status === "modified") s.status = "renamed"
      },
    },
    {
      re: /^(?:Binary files .* differ|GIT binary patch)$/,
      apply: (_m, s) => {
        s.status = "binary"
      },
    },
  ]

/**
 * Parse one patch body (a single scope's `git diff` output, possibly holding
 * several `diff --git` blocks) into sections, hunks and numbered rows. Anything
 * unrecognised is preserved verbatim as orphans — the renderer never drops
 * input it cannot explain.
 */
export function parsePatchBody(body: string, budget = diffBudget(FIRST_PAINT_MS)): ParsedPatchBody {
  const lines = body.split("\n")
  if (lines[lines.length - 1] === "") lines.pop()
  const parsed: ParsedPatchBody = { preamble: [], sections: [] }
  let section: ParsedPatchSection | null = null
  let hunk: PatchHunk | null = null
  let state: {
    columns: number
    oldLeft: number
    newLeft: number
    oldCursor: number
    newCursor: number
  } | null = null
  let inBinaryPayload = false

  const endHunk = () => {
    if (hunk) hunk.pairs = pairDelAddLines(hunk.rows, undefined, budget)
    hunk = null
    state = null
  }
  const pushOrphan = (line: string) => {
    if (section) section.orphans.push({ line, afterHunks: section.hunks.length })
    else parsed.preamble.push(line)
  }

  for (const line of lines) {
    if (SECTION_RE.test(line)) {
      endHunk()
      section = {
        status: "modified",
        binaryPayloadLines: 0,
        metaLines: [],
        hunks: [],
        orphans: [],
      }
      parsed.sections.push(section)
      inBinaryPayload = false
      continue
    }
    const hunkHeader = parseHunkHeader(line)
    if (hunkHeader && section) {
      endHunk()
      inBinaryPayload = false
      hunk = { header: hunkHeader.header, context: hunkHeader.context, rows: [] }
      section.hunks.push(hunk)
      state = {
        columns: hunkHeader.columns,
        oldLeft: hunkHeader.oldCount,
        newLeft: hunkHeader.newCount,
        oldCursor: hunkHeader.oldStart,
        newCursor: hunkHeader.newStart,
      }
      continue
    }
    if (hunk && state) {
      // `\ No newline at end of file` attaches to the previous row and does not
      // consume either range count.
      if (line.startsWith("\\")) {
        hunk.rows.push({ kind: "meta", text: line.slice(1).trimStart() || line })
        continue
      }
      if (state.oldLeft > 0 || state.newLeft > 0) {
        const prefix = line.slice(0, state.columns)
        if (prefix.length === state.columns && /^[ +-]+$/.test(prefix)) {
          const text = line.slice(state.columns)
          if (prefix.includes("+")) {
            hunk.rows.push({ kind: "add", text, newNo: state.newCursor++ })
            state.newLeft--
          } else if (prefix.includes("-")) {
            hunk.rows.push({ kind: "del", text, oldNo: state.oldCursor++ })
            state.oldLeft--
          } else {
            hunk.rows.push({
              kind: "context",
              text,
              oldNo: state.oldCursor++,
              newNo: state.newCursor++,
            })
            state.oldLeft--
            state.newLeft--
          }
          continue
        }
      }
      // Counts exhausted or a malformed row: close the hunk and fall through.
      endHunk()
    }
    if (inBinaryPayload) {
      if (line === "" || /^(?:literal|delta) \d+$/.test(line)) {
        inBinaryPayload = /^literal |^delta /.test(line)
        if (inBinaryPayload && section) section.binaryPayloadLines++
        continue
      }
      if (section) {
        section.binaryPayloadLines++
        continue
      }
    }
    const meta = section && META_RES.find(({ re }) => re.test(line))
    if (meta && section) {
      meta.apply(meta.re.exec(line)!, section)
      section.metaLines.push(line)
      continue
    }
    if (
      section &&
      /^(?:index |--- |\+\+\+ |similarity index |dissimilarity index |copy from |copy to )/.test(
        line
      )
    ) {
      section.metaLines.push(line)
      continue
    }
    if (section && /^(?:literal|delta) \d+$/.test(line)) {
      inBinaryPayload = true
      section.binaryPayloadLines++
      continue
    }
    pushOrphan(line)
  }
  endHunk()
  for (const file of parsed.sections) markMoves(file.hunks, budget)
  return parsed
}

/** Parse an RGB-ish colour value (`#rrggbb` or `rgb(r,g,b)`). */
function parseColor(value: string | undefined): [number, number, number] | null {
  if (!value) return null
  const hex = /^#([0-9a-f]{6})$/i.exec(value)
  if (hex) {
    const n = parseInt(hex[1], 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i.exec(value)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  return null
}

function toHex([r, g, b]: [number, number, number]): string {
  const p = (v: number) =>
    Math.round(Math.max(0, Math.min(255, v)))
      .toString(16)
      .padStart(2, "0")
  return `#${p(r)}${p(g)}${p(b)}`
}

/**
 * Mix `color` toward black (dark themes) or white (light themes) so it can sit
 * behind text as a tint. `keep` is the share of the role colour retained —
 * lower is subtler. Non-RGB values (ANSI names) return undefined: their tinted
 * variant cannot be computed, and callers degrade to emphasis without a fill.
 */
export function mixColor(
  color: string | undefined,
  toward: "black" | "white",
  keep: number
): string | undefined {
  const rgb = parseColor(color)
  if (!rgb) return undefined
  const target = toward === "black" ? 0 : 255
  return toHex([
    rgb[0] * keep + target * (1 - keep),
    rgb[1] * keep + target * (1 - keep),
    rgb[2] * keep + target * (1 - keep),
  ])
}

interface PatchColors {
  add: string
  del: string
  muted: string
  accent: string
  info: string
  addBg?: string
  delBg?: string
  addHot?: string
  delHot?: string
  hunkBg?: string
  emptyBg?: string
  mode?: "light" | "dark"
  codeTheme?: ReturnType<typeof paletteCodeTheme>
}

function patchColors(palette: ThemePalette | undefined): PatchColors {
  const add = palette?.diffAdded ?? "green"
  const del = palette?.diffRemoved ?? "red"
  const info = palette?.info ?? "blue"
  const muted = palette?.muted ?? "gray"
  // Light text implies a dark terminal (mix toward black); dark text or an
  // unset `text` implies a light/unknown surface (mix toward white… reversed:
  // unknown defaults to black, matching the dark-first built-in themes).
  const textRgb = parseColor(palette?.text)
  const toward =
    textRgb && (textRgb[0] * 0.2126 + textRgb[1] * 0.7152 + textRgb[2] * 0.0722) / 255 < 0.5
      ? "white"
      : "black"
  return {
    add,
    del,
    muted,
    accent: palette?.accent ?? "cyan",
    info,
    // GitHub keeps row tints faint (≈20% of the role colour into the surface)
    // and reserves a slightly stronger wash (≈45%) for the changed-word
    // highlight — anything higher reads as a solid block behind the code.
    addBg: mixColor(add, toward, 0.2),
    delBg: mixColor(del, toward, 0.2),
    addHot: mixColor(add, toward, 0.45),
    delHot: mixColor(del, toward, 0.45),
    hunkBg: mixColor(info, toward, 0.22),
    emptyBg: mixColor(muted, toward, 0.12),
    codeTheme: palette ? paletteCodeTheme(palette) : undefined,
    mode:
      palette?.codeKeyword?.startsWith("#") && !isNoColorEnv()
        ? toward === "black"
          ? "dark"
          : "light"
        : undefined,
  }
}

const span = (
  text: string,
  style: TerminalSpan["style"],
  extra?: Partial<TerminalSpan>
): TerminalSpan => ({ text, style, ...extra })

/** Split highlighted-code spans at changed-token boundaries and emphasise them. */
function emphasise(
  codeSpans: TerminalSpan[],
  segments: PatchSegment[] | undefined,
  hotBg: string | undefined
): TerminalSpan[] {
  if (!segments) return codeSpans
  const flags: boolean[] = []
  for (const segment of segments)
    for (let i = 0; i < segment.text.length; i++) flags.push(segment.hot === true)
  const out: TerminalSpan[] = []
  let pos = 0
  for (const source of codeSpans) {
    let runStart = 0
    for (let i = 1; i <= source.text.length; i++) {
      if (i === source.text.length || flags[pos + i] !== flags[pos + runStart]) {
        const hot = flags[pos + runStart] === true
        const text = source.text.slice(runStart, i)
        out.push(
          hot
            ? {
                ...source,
                text,
                bold: true,
                ...(hotBg ? { background: hotBg } : { underline: true }),
              }
            : { ...source, text }
        )
        runStart = i
      }
    }
    pos += source.text.length
  }
  return out
}

/** Set a background on every span missing one and pad the row to `width`. */
function paintRow(line: TerminalLine, bg: string | undefined, width: number): TerminalLine {
  if (!bg) return line
  const spans = line.spans.map((s) => (s.background === undefined ? { ...s, background: bg } : s))
  const used = terminalStringWidth(line.plain)
  if (used < width) spans.push(span(" ".repeat(width - used), "plain", { background: bg }))
  return { spans, plain: spans.map((s) => s.text).join("") }
}

interface FileShape {
  sections: { input: PatchSectionInput; parsed: ParsedPatchSection }[]
  preamble: string[]
  digits: number
  additions: number
  deletions: number
}

// The parsed rows are read-only during layout. Keep alignment across width
// changes, while bounding the retained source and per-line objects.
const patches = new LruCache<ParsedPatchBody>(16, {
  maxWeight: 4_000_000,
  weigh: (value, key) =>
    key.length * 2 +
    value.sections.reduce(
      (sum, section) => sum + section.hunks.reduce((n, h) => n + h.rows.length * 240, 0),
      0
    ),
})

const pendingPatches = new WeakSet<ParsedPatchBody>()

/** Time-slice slow hunks after paint. Work on private copies, publishing
 * only completed, still-current entries. Closing the viewer cancels the job. */
export function refinePatchLines(bodies: string[], onReady: () => void): (() => void) | undefined {
  const queue = bodies.flatMap((body) => {
    const parsed = patches.get(body)
    return parsed && pendingPatches.has(parsed) ? [{ body, parsed }] : []
  })
  if (!queue.length) return
  const budget = diffBudget(DIFF_BUDGET_MS - FIRST_PAINT_MS)
  function* refine() {
    const results = []
    for (const { body, parsed } of queue) {
      const next: ParsedPatchBody = { ...parsed, sections: [] }
      for (const section of parsed.sections) {
        const hunks: PatchHunk[] = []
        for (const hunk of section.hunks) {
          const rows = hunk.rows.map((row) => ({ ...row }))
          const pairs = new Map<PatchRow, PatchRow>()
          yield* alignDiffRows(rows, pairs, budget)
          if (performance.now() >= budget.until) return
          hunks.push({ ...hunk, rows, pairs })
          yield
        }
        markMoves(hunks, budget)
        next.sections.push({ ...section, hunks })
      }
      results.push({ body, parsed, next })
    }
    if (performance.now() >= budget.until) return
    let changed = false
    for (const { body, parsed, next } of results) {
      if (patches.get(body) !== parsed) continue
      patches.set(body, next)
      changed = true
    }
    if (changed) onReady()
  }
  const work = refine()
  let timer: ReturnType<typeof setTimeout>
  const run = () => {
    const until = Math.min(performance.now() + 4, budget.until)
    try {
      while (performance.now() < until) {
        if (work.next().done) return
      }
    } catch {
      // Alignment is optional. Keep the existing readable patch on failure.
      return
    }
    if (performance.now() < budget.until) timer = setTimeout(run, 0)
  }
  timer = setTimeout(run, 0)
  return () => clearTimeout(timer)
}

/** Parse every section body once and derive the shared gutter width + totals. */
function shape(sections: PatchSectionInput[]): FileShape {
  const out: FileShape = { sections: [], preamble: [], digits: 2, additions: 0, deletions: 0 }
  let maxNo = 0
  const budget = diffBudget(FIRST_PAINT_MS)
  budget.deferLarge = true
  for (const input of sections) {
    let parsed = patches.get(input.body)
    if (!parsed) {
      budget.deferred = false
      parsed = parsePatchBody(input.body, budget)
      if (budget.deferred) pendingPatches.add(parsed)
      patches.set(input.body, parsed)
    }
    out.preamble.push(...parsed.preamble)
    for (const section of parsed.sections) {
      out.sections.push({ input, parsed: section })
      for (const hunk of section.hunks) {
        for (const row of hunk.rows) {
          if (row.kind === "add") out.additions++
          if (row.kind === "del") out.deletions++
          maxNo = Math.max(maxNo, row.oldNo ?? 0, row.newNo ?? 0)
        }
      }
    }
  }
  out.digits = Math.max(2, String(maxNo).length)
  return out
}

/** Keep independent lexer states on either side. A folded gap, hunk or
 * filename marker ends both streams. Context uses the new side in unified. */
function highlightSides(rows: readonly PatchRow[], lang: string | undefined, colors: PatchColors) {
  const old = new Map<PatchRow, TerminalSpan[]>()
  const next = new Map<PatchRow, TerminalSpan[]>()
  if (!lang) return { old, next }
  const highlight = (block: PatchRow[], target: typeof old) => {
    if (!block.length) return
    const code = block.map((row) => row.text).join("\n")
    // Skip costly tokenization for generated/minified source; raw text is
    // preserved and still wraps normally.
    if (code.length > 64_000 || block.some((row) => row.text.length > 4000)) return
    const fallbackLang = lang === "tsx" ? "typescript" : lang === "jsx" ? "javascript" : lang
    const highlighted =
      (colors.mode && shikiLines(code, lang, colors.mode, target === old ? "old" : "new")) ??
      highlightBlockLines(code, fallbackLang, colors.codeTheme).map((line) =>
        ansiToSpans(line, "plain")
      )
    block.forEach((row, i) => target.set(row, highlighted[i]))
  }
  let start = 0
  for (let i = 0; i <= rows.length; i++) {
    if (i < rows.length && rows[i].kind !== "meta") continue
    const block = rows.slice(start, i)
    highlight(
      block.filter((row) => row.kind !== "add"),
      old
    )
    highlight(
      block.filter((row) => row.kind !== "del"),
      next
    )
    start = i + 1
  }
  return { old, next }
}

function rowBackground(row: PatchRow, colors: PatchColors) {
  if (row.whitespaceOnly) return undefined
  if (row.moved) return colors.hunkBg
  return row.kind === "add" ? colors.addBg : row.kind === "del" ? colors.delBg : undefined
}

function rowSign(row: PatchRow) {
  return (row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ") + (row.moved ? "⇄" : " ")
}

/**
 * Shared renderer from `DiffLine[]` (edit/write/apply_patch tool cards and
 * permission approval prompts) to styled `TerminalSpan[][]` rows — reuses the
 * exact same `patchColors`, whole-block syntax highlight, dynamic line-number
 * gutter, subtle row tint (`addBg`/`delBg`) and word-diff `hot` emphasis as the
 * `/diff` viewer (P18).
 */
export function renderDiffRows(
  diff: readonly DiffLine[],
  options: {
    lang?: string
    palette?: ThemePalette
    rulePrefix?: string
  } = {}
): TerminalSpan[][] {
  const colors = patchColors(options.palette)
  let maxNo = 0
  for (const line of diff) {
    maxNo = Math.max(maxNo, line.oldNo ?? 0, line.newNo ?? 0)
  }
  const digits = Math.max(3, String(maxNo).length)

  const { old, next } = highlightSides(diff, options.lang, colors)
  return diff.map((line) => {
    const out: TerminalSpan[] = []
    if (options.rulePrefix) out.push(span(options.rulePrefix, "muted"))
    if (line.kind === "meta") {
      out.push(span(" ".repeat(digits * 2 + 4), "muted"), span(line.text, "muted"))
      return out
    }
    const role = line.moved
      ? colors.info
      : line.kind === "add"
        ? colors.add
        : line.kind === "del"
          ? colors.del
          : undefined
    const rowBg = rowBackground(line, colors)
    const oldTxt = line.oldNo !== undefined ? String(line.oldNo) : ""
    const newTxt = line.newNo !== undefined ? String(line.newNo) : ""
    const sign = rowSign(line)
    const signStyle: TerminalSpan["style"] =
      line.kind === "add" ? "success" : line.kind === "del" ? "danger" : "muted"
    out.push(
      span(`${oldTxt.padStart(digits)} ${newTxt.padStart(digits)} `, signStyle, {
        ...(role ? { color: role } : {}),
        ...(rowBg ? { background: rowBg } : {}),
      }),
      span(sign, signStyle, {
        bold: true,
        ...(role ? { color: role } : {}),
        ...(rowBg ? { background: rowBg } : {}),
      })
    )
    const body = codeSpans(line, (line.kind === "del" ? old : next).get(line) ?? null, colors)
    for (const s of body) {
      out.push(rowBg && s.background === undefined ? { ...s, background: rowBg } : s)
    }
    return out
  })
}

const whitespaceMarkers = (text: string) => text.replace(/ /g, "·").replace(/\t/g, "→")

function searchableCode(row: PatchRow): string {
  return row.whitespaceOnly ? row.text.replace(/^\s+|\s+$/g, whitespaceMarkers) : row.text
}

/** Row spans for one code line: gutter numbers + sign + code (no bg yet). */
function codeSpans(
  row: PatchRow,
  highlighted: TerminalSpan[] | null,
  colors: PatchColors
): TerminalSpan[] {
  const role = row.kind === "add" ? colors.add : row.kind === "del" ? colors.del : undefined
  if (row.whitespaceOnly) {
    const start = row.text.length - row.text.trimStart().length
    const end = row.text.trimEnd().length
    const visible = (s: string) => span(whitespaceMarkers(s), "muted")
    return [
      visible(row.text.slice(0, start)),
      span(row.text.slice(start, end), "plain"),
      visible(row.text.slice(end)),
    ]
  }
  if (row.moved) {
    const code = highlighted ?? [span(row.text, "plain")]
    return row.moveLine === undefined
      ? code
      : [...code, span("  " + (row.moved === "from" ? "→" : "←") + " " + row.moveLine, "muted")]
  }
  const hotBg = row.kind === "add" ? colors.addHot : colors.delHot
  if (!highlighted) {
    const base = emphasise(
      row.segments
        ? row.segments.map((s) => span(s.text, "plain", role ? { color: role } : undefined))
        : [span(row.text, "plain", role ? { color: role } : undefined)],
      row.segments,
      hotBg
    )
    return base
  }
  return emphasise(highlighted, row.segments, hotBg)
}

interface RenderContext {
  colors: PatchColors
  digits: number
  width: number
  translate: PatchViewOptions["translate"]
}

/** Number/sign gutter prefix cells for a code row (unified layout). */
function gutterSpans(row: PatchRow, ctx: RenderContext): TerminalSpan[] {
  const oldTxt = row.kind !== "add" && row.oldNo !== undefined ? String(row.oldNo) : ""
  const newTxt = row.kind !== "del" && row.newNo !== undefined ? String(row.newNo) : ""
  const role = row.moved
    ? ctx.colors.info
    : row.kind === "add"
      ? ctx.colors.add
      : row.kind === "del"
        ? ctx.colors.del
        : undefined
  return [
    span(`${oldTxt.padStart(ctx.digits)} ${newTxt.padStart(ctx.digits)} `, "muted"),
    span(rowSign(row), "muted", role ? { color: role, bold: true } : undefined),
  ]
}

const gutterWidth = (ctx: RenderContext) => ctx.digits * 2 + 4

// Use the renderer's actual breaks, before gutters and padding. Cell widths
// cannot be divided into string offsets for wide or combining characters.
function recordWraps(anchor: LogicalRow, rows: TerminalLine[], prefixLength = 0) {
  if (rows.length < 2) return
  let offset = -prefixLength
  anchor.wraps = []
  for (let i = 0; i < rows.length - 1; i++) {
    offset += rows[i].plain.toLowerCase().length
    anchor.wraps.push(offset)
  }
}

export function patchLineAtOffset(row: LogicalRow, offset: number): number {
  let line = row.line
  if (row.wraps) {
    for (const start of row.wraps) {
      if (start > offset) break
      line++
    }
  }
  return line
}

function pushWrapped(
  out: TerminalLine[],
  anchor: LogicalRow,
  prefix: TerminalSpan[],
  content: TerminalSpan[],
  ctx: RenderContext,
  bg?: string
): void {
  const prefixText = prefix.map((s) => s.text).join("")
  let prefixCells = terminalStringWidth(prefixText)
  let prefixLength = 0
  if (prefixCells && prefixCells + 2 > ctx.width) {
    content = [...prefix, ...content]
    prefix = []
    prefixCells = 0
    prefixLength = prefixText.length
  }
  const rows = wrapTerminalSpans(content, Math.max(1, ctx.width - prefixCells), { hard: true })
  recordWraps(anchor, rows, prefixLength)
  rows.forEach((row, i) => {
    const indent = i === 0 || prefixCells === 0 ? [] : [span(" ".repeat(prefixCells), "muted")]
    const line: TerminalLine = {
      spans: [...(i === 0 ? prefix : indent), ...row.spans],
      plain: "",
    }
    line.plain = line.spans.map((s) => s.text).join("")
    out.push(paintRow(line, bg, ctx.width))
  })
}

function hunkHeaderRow(
  hunk: PatchHunk,
  ctx: RenderContext,
  input?: PatchSectionInput
): TerminalLine {
  const lineNumber = input?.lineLinks
    ? hunk.rows.find((row) => row.newNo !== undefined)?.newNo
    : undefined
  const spans = [
    span(" ".repeat(ctx.digits * 2 + 2), "muted"),
    span("┃ ", "muted", { color: ctx.colors.info }),
    span(hunk.header, "muted", {
      color: ctx.colors.info,
      bold: true,
      ...(input?.localPath
        ? { href: terminalFileHref(input.localPath, lineNumber), trustedHref: true }
        : {}),
    }),
  ]
  if (hunk.context) spans.push(span(` ${hunk.context}`, "muted"))
  const line: TerminalLine = { spans, plain: spans.map((s) => s.text).join("") }
  return paintRow(line, ctx.colors.hunkBg, ctx.width)
}

/** Chips on a section header: label (scope), file status, +/- stats. */
function sectionHeaderRow(
  input: PatchSectionInput,
  section: ParsedPatchSection,
  ctx: RenderContext,
  showLabel: boolean
): TerminalLine | null {
  const parts: TerminalSpan[] = []
  if (input.pathLabel)
    parts.push(
      span(
        input.pathLabel,
        "accent",
        input.localPath && section.status !== "deleted"
          ? { href: terminalFileHref(input.localPath), trustedHref: true }
          : undefined
      )
    )
  if (showLabel && input.label) parts.push(span(input.label, "accent"))
  if (section.status === "added")
    parts.push(span(ctx.translate("statusNew"), "muted", { color: ctx.colors.add }))
  else if (section.status === "deleted")
    parts.push(span(ctx.translate("statusDeleted"), "muted", { color: ctx.colors.del }))
  else if (section.status === "renamed")
    parts.push(
      span(
        section.renameFrom
          ? ctx.translate("statusRenamedFrom", { from: section.renameFrom })
          : ctx.translate("statusRenamed"),
        "muted",
        { color: ctx.colors.info }
      )
    )
  else if (section.status === "binary")
    parts.push(span(ctx.translate("binary"), "muted", { color: ctx.colors.info }))
  else if (section.status === "mode" && section.modeChange)
    parts.push(
      span(
        ctx.translate("modeChange", { from: section.modeChange.from, to: section.modeChange.to }),
        "muted",
        { color: ctx.colors.info }
      )
    )
  if (section.binaryPayloadLines > 0)
    parts.push(span(ctx.translate("binaryData", { count: section.binaryPayloadLines }), "muted"))
  if (parts.length === 0) return null
  const chips = intersperse(parts, span(" · ", "muted"))
  const used = 2 + terminalStringWidth(chips.map((s) => s.text).join("")) + 1
  const spans = [
    span("─ ", "muted"),
    ...chips,
    span(" " + "─".repeat(Math.max(1, ctx.width - used)), "muted"),
  ]
  return { spans, plain: spans.map((s) => s.text).join("") }
}

function intersperse(spans: TerminalSpan[], joiner: TerminalSpan): TerminalSpan[] {
  const out: TerminalSpan[] = []
  spans.forEach((s, i) => {
    if (i > 0) out.push({ ...joiner })
    out.push(s)
  })
  return out
}

/** Lay out each column independently. A continuation has no line number,
 * and the shorter column is padded to the taller side's physical height. */
function splitCell(
  row: PatchRow | undefined,
  locate: (row: PatchRow) => LogicalRow,
  side: "old" | "new",
  highlighted: Map<PatchRow, TerminalSpan[]>,
  ctx: RenderContext,
  width: number
): TerminalSpan[][] {
  if (!row) return []
  const num = side === "old" ? row.oldNo : row.newNo
  const role = row.moved
    ? ctx.colors.info
    : row.kind === "add"
      ? ctx.colors.add
      : row.kind === "del"
        ? ctx.colors.del
        : undefined
  const code = codeSpans(row, highlighted.get(row) ?? null, ctx.colors)
  const codeWidth = width - ctx.digits - 3
  const bg = rowBackground(row, ctx.colors)
  const rows = wrapTerminalSpans(code, codeWidth, { hard: true })
  recordWraps(locate(row), rows)
  return rows.map((line, index) => {
    const spans = [
      span((index ? "" : String(num ?? "")).padStart(ctx.digits) + " ", "muted"),
      span(index ? "↳ " : rowSign(row), "muted", role ? { color: role, bold: true } : undefined),
      ...line.spans,
      span(" ".repeat(Math.max(0, codeWidth - terminalStringWidth(line.plain))), "plain"),
    ]
    return bg
      ? spans.map((s) => (s.background === undefined ? { ...s, background: bg } : s))
      : spans
  })
}

/** Render only the pairs chosen by the same alignment that assigned hot
 * segments, inserting empty cells before, between and after matched rows. */
function splitPairs({ rows, pairs }: PatchHunk) {
  const out: Array<{ old?: PatchRow; next?: PatchRow; meta?: PatchRow }> = []
  let i = 0
  while (i < rows.length) {
    const row = rows[i]
    if (row.kind === "context") {
      out.push({ old: row, next: row })
      i++
      continue
    }
    if (row.kind === "meta") {
      out.push({ meta: row })
      i++
      continue
    }
    const first = i
    while (rows[i]?.kind === "del") i++
    const added = i
    while (rows[i]?.kind === "add") i++
    let right = added
    for (let left = first; left < added; left++) {
      const old = rows[left]
      const next = pairs?.get(old)
      if (next) {
        while (right < i && rows[right] !== next) out.push({ next: rows[right++] })
        right++
      }
      out.push({ old, next })
    }
    while (right < i) out.push({ next: rows[right++] })
  }
  return out
}

/** Render the parsed shape into TerminalLines for the chosen layout. */
export function preparePatchLines(
  sections: PatchSectionInput[],
  options: PatchViewOptions
): PreparedPatch {
  const ctx: RenderContext = {
    colors: patchColors(options.palette),
    digits: 2,
    width: Math.max(1, Math.floor(options.width)),
    translate: options.translate,
  }
  const file = shape(sections)
  ctx.digits = file.digits
  const out: TerminalLine[] = []
  const hunkRows: number[] = []
  const logicalRows: PreparedPatch["logicalRows"] = []
  const anchor = (text: string): LogicalRow => ({
    text: sanitizeTerminalText(text),
    line: out.length,
  })
  const addRow = (text: string) => {
    const row = anchor(text)
    logicalRows.push(row)
    return row
  }
  const splitUnavailable = options.layout === "split" && ctx.width < 2 * (ctx.digits + 5) + 3

  for (const line of file.preamble) {
    pushWrapped(out, addRow(line), [], [span(line || " ", "muted")], ctx)
  }

  const showLabel = sections.filter((s) => s.label).length > 1
  for (const { input, parsed } of file.sections) {
    const header = sectionHeaderRow(input, parsed, ctx, showLabel)
    if (header) {
      pushWrapped(out, addRow(header.plain), [], header.spans, ctx)
    }
    let hunkIndex = 0
    const flushOrphans = () => {
      for (const orphan of parsed.orphans.filter((o) => o.afterHunks === hunkIndex)) {
        pushWrapped(
          out,
          addRow(orphan.line),
          [span(" ".repeat(gutterWidth(ctx)), "muted")],
          [span(orphan.line, "muted")],
          ctx
        )
      }
    }
    flushOrphans()
    for (const hunk of parsed.hunks) {
      hunkIndex++
      hunkRows.push(out.length)
      const divider = hunkHeaderRow(hunk, ctx, parsed.status === "deleted" ? undefined : input)
      pushWrapped(out, addRow(divider.plain), [], divider.spans, ctx, ctx.colors.hunkBg)
      const { old, next } = highlightSides(hunk.rows, options.lang, ctx.colors)
      if (options.layout === "split" && !splitUnavailable) {
        const offsets = new Map<PatchRow, LogicalRow>()
        const locate = (row: PatchRow) => {
          const source = anchor(searchableCode(row))
          offsets.set(row, source)
          return source
        }
        for (const pair of splitPairs(hunk)) {
          if (pair.meta) {
            pushWrapped(
              out,
              locate(pair.meta),
              [span(" ".repeat(ctx.digits * 2 + 2), "muted"), span("\\ ", "muted")],
              [span(pair.meta.text, "muted")],
              ctx
            )
            continue
          }
          const leftW = Math.floor((ctx.width - 3) / 2)
          const rightW = ctx.width - 3 - leftW
          const left = splitCell(pair.old, locate, "old", old, ctx, leftW)
          const right = splitCell(pair.next, locate, "new", next, ctx, rightW)
          const blank = (w: number) => [
            span(" ".repeat(w), "plain", { background: ctx.colors.emptyBg }),
          ]
          for (let index = 0; index < Math.max(left.length, right.length); index++) {
            const spans = [
              ...(left[index] ?? blank(leftW)),
              span(" │ ", "muted"),
              ...(right[index] ?? blank(rightW)),
            ]
            out.push({ spans, plain: spans.map((s) => s.text).join("") })
          }
        }
        for (const row of hunk.rows) logicalRows.push(offsets.get(row)!)
      } else {
        for (const row of hunk.rows) {
          const source = addRow(searchableCode(row))
          if (row.kind === "meta") {
            pushWrapped(
              out,
              source,
              [span(" ".repeat(ctx.digits * 2 + 2), "muted"), span("\\ ", "muted")],
              [span(row.text, "muted")],
              ctx
            )
            continue
          }
          const bg = rowBackground(row, ctx.colors)
          pushWrapped(
            out,
            source,
            gutterSpans(row, ctx),
            codeSpans(row, (row.kind === "del" ? old : next).get(row) ?? null, ctx.colors),
            ctx,
            bg
          )
        }
      }
      flushOrphans()
    }
    // Orphans recorded after the final hunk (or in a hunk-less section).
    for (const orphan of parsed.orphans.filter((o) => o.afterHunks > hunkIndex)) {
      pushWrapped(
        out,
        addRow(orphan.line),
        [span(" ".repeat(gutterWidth(ctx)), "muted")],
        [span(orphan.line, "muted")],
        ctx
      )
    }
  }
  return { lines: out, hunkRows, logicalRows, splitUnavailable }
}
