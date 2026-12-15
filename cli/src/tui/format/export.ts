/**
 * Pure formatters for `/export` — render a session's on-disk transcript
 * (`TranscriptEntry` rows, the CLI's append-only JSONL store) to markdown / json /
 * jsonl. `jsonl` is the portable shape (one record per line, the provider
 * conversation once, on the last checkpoint — see {@link lastCheckpointRows});
 * `json` is a pretty array of the same records; `markdown` is a readable
 * document. Kept pure so the controller's fs side is the only thing that needs
 * a fake in tests.
 */
import { cellToText } from "./scrollback-search"
import {
  TranscriptSnapshots,
  type TranscriptEntry,
  type TranscriptRole,
} from "../../agent/transcript"
import type { Cell } from "../state/types"

export type ExportFormat = "markdown" | "json" | "jsonl"

/** Normalize a user-supplied format token; unknown/empty defaults to markdown. */
export function normalizeExportFormat(raw: string | undefined): ExportFormat {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "json":
      return "json"
    case "jsonl":
      return "jsonl"
    case "md":
    case "markdown":
    case "":
      return "markdown"
    default:
      return "markdown"
  }
}

/** File extension for a format (`markdown` → `md`). */
export function exportExtension(format: ExportFormat): string {
  return format === "markdown" ? "md" : format
}

const ROLE_HEADING: Record<TranscriptRole, string> = {
  user: "User",
  assistant: "Assistant",
  system: "System",
}

/** The provider conversation a decoded row restores from, when it has one. */
function checkpointMessages(entry: TranscriptEntry): unknown[] | undefined {
  const history = entry.meta?.runtimeHistory as { messages?: unknown } | undefined
  return Array.isArray(history?.messages) ? history.messages : undefined
}

/**
 * `entry` without its provider history when that history carries messages: a
 * full checkpoint (`messages`) or a stored delta (`addedMessages`, plus the
 * chain `base` it only makes sense against). History without messages — a
 * native SDK session reference — is kept: it never repeats the conversation.
 */
function withoutProviderMessages(entry: TranscriptEntry): TranscriptEntry {
  const history = entry.meta?.runtimeHistory as Record<string, unknown> | undefined
  if (!history || !(Array.isArray(history.messages) || Array.isArray(history.addedMessages))) {
    return entry
  }
  const { runtimeHistory: _dropped, ...meta } = entry.meta ?? {}
  if (Object.keys(meta).length > 0) return { ...entry, meta }
  const { meta: _empty, ...rest } = entry
  return rest
}

/**
 * The records a json/jsonl export writes: every stored row in order, with the
 * provider conversation written once. The last row whose provider checkpoint
 * decodes completely carries it expanded in full — exactly the history a
 * resume restores from, and the same record the session's expanded view holds
 * at that row. Every other row drops a provider history that carries messages,
 * so the export grows with the conversation instead of with its square.
 *
 * `stored` yields the rows as written (provider deltas included) and is called
 * twice: once to find that last checkpoint, then again to emit. Both calls must
 * yield the same rows. The scan keeps only an index (each decoded row is
 * dropped once checked); the emitting pass pulls one stored row per record and
 * materializes only the final checkpoint.
 */
export function* lastCheckpointRows(
  stored: () => Iterable<TranscriptEntry>
): Generator<TranscriptEntry> {
  const scan = new TranscriptSnapshots()
  let last = -1
  let index = 0
  for (const row of stored()) {
    if (checkpointMessages(scan.read(row)) !== undefined) last = index
    index += 1
  }
  const decode = new TranscriptSnapshots()
  index = 0
  for (const row of stored()) {
    // Every row advances the decoder, so the last checkpoint expands against
    // the chain the session wrote; only that one is materialized.
    yield index === last ? decode.read(row) : withoutProviderMessages(decode.read(row, false))
    index += 1
  }
}

/**
 * Render the transcript to the requested format as a sequence of chunks, one
 * per row, pulling each row only when its chunk is requested, so memory stays
 * at one row instead of every row plus their concatenation. The concatenated
 * chunks are exactly the document the formats produce (`json` matches
 * `JSON.stringify(rows, null, 2)`).
 */
export function* transcriptExportChunks(
  entries: Iterable<TranscriptEntry>,
  format: ExportFormat
): Generator<string> {
  if (format === "jsonl") {
    for (const e of entries) yield `${JSON.stringify(e)}\n`
    return
  }
  if (format === "json") {
    let empty = true
    for (const e of entries) {
      // An array element is the element's own pretty form, indented one level.
      // JSON escapes newlines inside strings, so every raw newline is layout.
      const element = JSON.stringify(e, null, 2).replaceAll("\n", "\n  ")
      yield `${empty ? "[\n  " : ",\n  "}${element}`
      empty = false
    }
    yield empty ? "[]\n" : "\n]\n"
    return
  }
  yield "# Conversation export\n"
  for (const e of entries) {
    yield `\n## ${ROLE_HEADING[e.role] ?? e.role}\n\n${e.content.trim()}\n`
  }
}

/**
 * Heading for each transcript cell kind in the clipboard export, or null to drop
 * the cell. Notices are ephemeral UI chatter ("Copied…", "Mouse: scroll…") — they
 * are not part of the conversation and would only pollute a paste.
 */
// Export headings are a locale-independent artifact, like ROLE_HEADING above;
// keep the established English format even when the live TUI is translated.
const CELL_HEADING: Record<Cell["kind"], string | null> = {
  user: "## User",
  assistant: "## Assistant",
  thinking: "### Thinking",
  commentary: "### Commentary",
  tool: "### Tool",
  "content-part": "### Content",
  "canonical-event": "### Event",
  bash: "### Shell",
  todo: "### Todos",
  plan: "### Plan",
  error: "### Error",
  notice: null,
}

/** Cell kinds whose body is program output, not prose — fenced so a paste keeps
 * its formatting instead of being re-flowed as markdown. */
const FENCED_KINDS = new Set<Cell["kind"]>(["tool", "bash"])

/**
 * Render the LIVE transcript (the in-memory cells the TUI is showing) as
 * markdown, for the copy-transcript chord.
 *
 * Distinct from {@link transcriptExportChunks}, which renders the persisted
 * `TranscriptEntry[]` store and therefore only knows user/assistant/system
 * turns. This one covers every cell kind on screen — tool calls, shell output,
 * thinking, plans — because "copy the conversation" should hand over what you
 * are actually looking at. Both share {@link cellToText} with find/search, so a
 * cell renders to the same text everywhere.
 */
/** Pick a backtick fence strictly longer than any run of backticks in `body`
 * so embedded triple-backtick blocks never corrupt exported Markdown (P39). */
export function markdownFence(body: string): string {
  let maxRun = 0
  for (const m of body.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length
  }
  return "`".repeat(Math.max(3, maxRun + 1))
}

/** Wrap `body` in a backtick code fence strictly longer than any embedded run. */
export function wrapMarkdownFence(body: string, language = ""): string {
  const fence = markdownFence(body)
  return `${fence}${language}\n${body}\n${fence}`
}

export function formatCellsAsMarkdown(cells: readonly Cell[]): string {
  const parts: string[] = []
  for (const cell of cells) {
    const heading = CELL_HEADING[cell.kind]
    if (heading === null || heading === undefined) continue
    const body = cellToText(cell).trim()
    if (!body) continue
    parts.push(heading, "", FENCED_KINDS.has(cell.kind) ? wrapMarkdownFence(body) : body, "")
  }
  return parts.length === 0 ? "" : `# Conversation\n\n${parts.join("\n")}`
}
