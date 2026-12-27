// Builders for the chat-composer's `kind: "file"` context chips (the same
// `ContextSelectionRef` the DiffPane's "send to chat" stages). Kept pure and
// dep-injected so the workbench, the file tree and the problems panel share
// one snapshot contract — and so tests never touch the transport layer.
//
// Snapshot rules, matching how the composer consumes the chip:
//  - an OPEN file stages its live buffer (the draft the user is looking at),
//    never the stale disk copy — the agent reads files itself, the chip's job
//    is to say exactly what the user pointed at;
//  - a line range narrows the snapshot to that excerpt, like a diff hunk;
//  - a folder stages a formatted child listing — the honest "context" for a
//    directory since it has no file body;
//  - a problem stages "location — diagnostic + the offending line", so the
//    agent sees both the complaint and the code it complains about.

import { clipToBytes } from "@cognia/companion-client/clip-to-bytes"
import type { FileSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"
import type { WorkspaceEntry } from "@/lib/files/types"
import type { readWorkspaceFile } from "@/lib/files/workspace-fs"

export interface FileContextChatDeps {
  readFile: typeof readWorkspaceFile
  listDir: (root: string, rel?: string) => Promise<WorkspaceEntry[]>
}

/** Snapshots beyond this many UTF-8 bytes are truncated — a chip is context, not a transfer. */
export const FILE_SNAPSHOT_MAX_BYTES = 64 * 1024
/** Folder listings beyond this keep the first entries and a "… and N more" tail. */
const FOLDER_LISTING_MAX_ENTRIES = 200

const basename = (relPath: string) => relPath.split("/").pop() ?? relPath

/** Characters looked at to find where a character that spans several code points starts. */
const GRAPHEME_WINDOW = 256

/** `at`, or the start of the character it falls inside. */
function graphemeStart(text: string, at: number): number {
  const from = Math.max(0, at - GRAPHEME_WINDOW, text.lastIndexOf("\n", at - 1) + 1)
  const segment = new Intl.Segmenter(undefined, { granularity: "grapheme" })
    .segment(text.slice(from, at + GRAPHEME_WINDOW))
    .containing(at - from)
  return segment ? from + segment.index : at
}

function truncate(body: string): string {
  // Every character is at least one byte, so one past the cap is enough to
  // measure and a huge buffer is never encoded whole.
  const head = body.slice(0, FILE_SNAPSHOT_MAX_BYTES + 1)
  const clipped = clipToBytes(head, FILE_SNAPSHOT_MAX_BYTES)
  if (!clipped.truncated) return body
  return `${body.slice(0, graphemeStart(body, clipped.text.length))}\n…`
}

/** Where a Monaco selection or marker starts and ends, both 1-based. */
interface EditorRange {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

/**
 * The lines an editor range covers. One that ends in front of a line's first
 * character — selecting a whole line, or dragging to the start of the next —
 * does not cover that line.
 */
export function fileRangeOf(range: EditorRange): NonNullable<FileSelectionRef["range"]> {
  const { startLineNumber, startColumn, endLineNumber, endColumn } = range
  if (endColumn <= 1 && endLineNumber > startLineNumber) {
    return { startLine: startLineNumber, endLine: endLineNumber - 1, startColumn }
  }
  return { startLine: startLineNumber, endLine: endLineNumber, startColumn, endColumn }
}

/**
 * Read the snapshot body for a file: the open buffer when the caller has one,
 * else disk. A read failure degrades to an empty body rather than dropping the
 * chip — the relPath reference itself is still meaningful to the agent.
 */
async function fileBody(
  deps: FileContextChatDeps,
  rootPath: string,
  relPath: string,
  draftContent?: string
): Promise<string> {
  if (draftContent !== undefined) return draftContent
  try {
    // One byte past the cap, so a file the read cut short is marked as cut.
    return await deps.readFile(rootPath, relPath, FILE_SNAPSHOT_MAX_BYTES + 1)
  } catch {
    return ""
  }
}

/** Slice a 1-based inclusive line range out of `body`. */
function lineRangeExcerpt(body: string, range: { startLine: number; endLine: number }): string {
  const lines = body.split("\n")
  const start = Math.max(1, range.startLine)
  const end = Math.min(lines.length, Math.max(start, range.endLine))
  return lines.slice(start - 1, end).join("\n")
}

interface FileContextOptions {
  rootPath: string
  relPath: string
  /** Live buffer when the file is open — wins over the disk read. */
  draftContent?: string
  /** Narrow the chip to a line range (Monaco selection, marker span). */
  range?: FileSelectionRef["range"]
  /**
   * Pre-captured text for the range (the editor's `getValueInRange`), so the
   * chip holds exactly what was selected rather than a re-sliced guess. The
   * file itself is then not read.
   */
  selectedText?: string
  deps: FileContextChatDeps
}

/** Stage a file — or a range inside one — as a chat context chip. */
export async function buildFileContextSelection(
  opts: FileContextOptions
): Promise<FileSelectionRef> {
  let snapshot: string
  if (opts.range && opts.selectedText !== undefined) {
    snapshot = truncate(opts.selectedText)
  } else {
    const body = await fileBody(opts.deps, opts.rootPath, opts.relPath, opts.draftContent)
    snapshot = truncate(opts.range ? lineRangeExcerpt(body, opts.range) : body)
  }
  return {
    kind: "file",
    relPath: opts.relPath,
    title: basename(opts.relPath),
    snapshot,
    comment: "",
    ...(opts.range ? { range: opts.range } : {}),
  }
}

/**
 * Stage a diff — a file's whole diff, or one change of it — as a chat context
 * chip. The snapshot is the patch itself, capped like any chip. A change keeps
 * the new-side lines it covers, so the reply can be about those lines and two
 * changes of one file stay two chips instead of one replacing the other.
 */
export function buildDiffContextSelection(opts: {
  path: string
  diffText: string
  range?: { startLine: number; endLine: number }
}): FileSelectionRef {
  const { range } = opts
  const lines = range
    ? range.endLine > range.startLine
      ? `${range.startLine}-${range.endLine}`
      : `${range.startLine}`
    : null
  return {
    kind: "file",
    relPath: opts.path,
    title: lines ? `${basename(opts.path)}:${lines}` : basename(opts.path),
    snapshot: truncate(opts.diffText),
    comment: "",
    ...(range ? { range } : {}),
    subject: { kind: "diff" },
  }
}

/**
 * Stage a folder as a chat context chip. The body is its direct-child listing
 * (`name/` marks directories) — enough for the agent to know the layout
 * without us inlining every descendant file.
 */
export async function buildFolderContextSelection(opts: {
  rootPath: string
  relPath: string
  deps: FileContextChatDeps
}): Promise<FileSelectionRef> {
  let entries: WorkspaceEntry[] = []
  try {
    entries = await opts.deps.listDir(opts.rootPath, opts.relPath)
  } catch {
    entries = []
  }
  const shown = entries.slice(0, FOLDER_LISTING_MAX_ENTRIES)
  const lines = shown.map((entry) => `  ${basename(entry.relPath)}${entry.isDir ? "/" : ""}`)
  if (entries.length > shown.length) {
    lines.push(`  … and ${entries.length - shown.length} more`)
  }
  return {
    kind: "file",
    relPath: opts.relPath,
    title: `${basename(opts.relPath)}/`,
    snapshot: `${opts.relPath}/ (${entries.length} items)\n${lines.join("\n")}`,
    comment: "",
  }
}

export interface ProblemMarkerLike {
  message: string
  /** Panel severity label: "error" | "warning" | "info" | "hint". */
  kind: string
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
  source?: string
}

/**
 * Stage a diagnostic as a chat context chip. The snapshot pairs the marker
 * (`path:line:col — kind: message (source)`) with the offending line read
 * from the buffer/disk, so "ask the agent to fix this" carries everything
 * the fix needs.
 */
export async function buildProblemContextSelection(opts: {
  rootPath: string
  relPath: string
  marker: ProblemMarkerLike
  /** Live buffer when the file is open — wins over the disk read. */
  draftContent?: string
  deps: FileContextChatDeps
}): Promise<FileSelectionRef> {
  const { marker } = opts
  const body = await fileBody(opts.deps, opts.rootPath, opts.relPath, opts.draftContent)
  const codeLine = body.split("\n")[marker.startLineNumber - 1]?.trim() ?? ""
  const head =
    `${opts.relPath}:${marker.startLineNumber}:${marker.startColumn} — ` +
    `${marker.kind}: ${marker.message}` +
    (marker.source ? ` (${marker.source})` : "")
  return {
    kind: "file",
    relPath: opts.relPath,
    title: `${basename(opts.relPath)}:${marker.startLineNumber}`,
    snapshot: codeLine ? `${head}\n\n${marker.startLineNumber} | ${codeLine}` : head,
    comment: "",
    range: fileRangeOf(marker),
    subject: { kind: "diagnostic", id: `${marker.kind}:${marker.source ?? ""}:${marker.message}` },
  }
}

/** Cap on a whole file's staged diagnostics — a chip is context, not a dump. */
export const PROBLEM_LIST_MAX_MARKERS = 20

/**
 * Stage every diagnostic of one file as a single chip — the "fix all problems
 * in this file" case. The snapshot is the marker list (`line:col kind: msg`),
 * not the file body: the agent reads the file itself through its own tools.
 */
export function buildProblemsContextSelection(opts: {
  relPath: string
  markers: ProblemMarkerLike[]
}): FileSelectionRef {
  const shown = opts.markers.slice(0, PROBLEM_LIST_MAX_MARKERS)
  const lines = shown.map(
    (m) =>
      `${m.startLineNumber}:${m.startColumn} ${m.kind}: ${m.message}` +
      (m.source ? ` (${m.source})` : "")
  )
  if (opts.markers.length > shown.length) {
    lines.push(`… and ${opts.markers.length - shown.length} more`)
  }
  return {
    kind: "file",
    relPath: opts.relPath,
    title: `${basename(opts.relPath)} (${opts.markers.length})`,
    snapshot: `${opts.relPath} — ${opts.markers.length} problems\n${lines.join("\n")}`,
    comment: "",
    subject: { kind: "diagnostic" },
  }
}
