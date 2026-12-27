/**
 * Find a past session by what was said in it, for the session sidebar
 * and `/sessions`.
 *
 * The searchable text of a session is what resuming it puts on screen and
 * Ctrl+F then searches: the transcript, read through the transcript reader
 * and replayed into cells (messages, tool calls and their results, reasoning),
 * each cell's text as the find bar sees it. Only the replay's own markers
 * ("steps not saved", "turn stopped") are left out: they are not something
 * the session said, and nearly every session carries one. A query matches the
 * way Ctrl+F matches — trimmed, case-insensitive, one hit per matching line —
 * so opening a hit can hand the same query to the find bar, whose first match
 * is the line the preview showed.
 *
 * Nothing is read until someone searches message text. A search walks the
 * sessions it is given in the slices `listSessionsAsync` uses, handing the
 * event loop back every few milliseconds, so typing never waits on a long
 * history; it reports what it has found as it goes and stops when aborted.
 *
 * What one search learns is kept for the next, per session and per transcript
 * revision (the summary index's key: inode, size, change time), so a changed
 * transcript is read again and an unchanged one is not:
 * - the text itself, in a least-recently-used cache capped at
 *   {@link BODY_CACHE_CHARS} characters across all sessions; an evicted
 *   session is simply read again;
 * - the queries a session does not contain: a longer query that includes one
 *   of them cannot match either, so refining a query skips those sessions
 *   without reading them.
 * (The raw file is no shortcut: replayed tool headers, ranges and structured
 * results are text the file never holds verbatim.)
 * A search returns at most one match per session, its first, with a count of
 * the rest — never every hit.
 *
 * Incognito sessions are never written to disk, so there is nothing of theirs
 * to find. Which sessions are searched (archived ones or not) is the caller's
 * list: the one it shows.
 */
import path from "node:path"

import {
  transcriptBatches,
  realTranscriptFs,
  sessionTranscriptPath,
  SESSIONS_DIR,
  type TranscriptEntry,
  type TranscriptFs,
} from "../../agent/transcript"
import { runSliced, tryTranscriptRevision } from "../components/sessions-list"
import { cellToText } from "../format/scrollback-search"
import { replayTranscriptBatches } from "../format/transcript"
import type { CliLocale } from "../i18n"
import { stringWidth, truncateToWidth } from "../markdown/width"
import { sanitizeTerminalText } from "../render/terminal-block"
import type { SessionBodyMatch, SessionBodyResults } from "../state/types"
import { graphemeSegments } from "../text/graphemes"

/** The shortest query a message-text search runs for. A single character
 * matches nearly every session and says nothing about which one is meant. */
export const BODY_QUERY_MIN = 2

/** Conversation text kept in memory between searches, all sessions together. */
export const BODY_CACHE_CHARS = 16 * 1024 * 1024

/** Queries a transcript revision is remembered not to contain. */
const ABSENT_KEPT = 8
/** Entries parsed, or cells read, between yields while one long transcript is indexed. */
const ITEMS_PER_STEP = 256
/** How often a running search reports what it has found. */
const PROGRESS_MS = 100
/** Context kept from the matching line before and after the match. */
const SNIPPET_BEFORE = 80
const SNIPPET_AFTER = 160
/** What one replayed cell costs the cache beyond its text, in characters. */
const CELL_COST = 8

/** The query as Ctrl+F matches it: trimmed and lowercased. */
export function bodySearchNeedle(query: string): string {
  return query.trim().toLowerCase()
}

/** Whether a needle is worth searching for: long enough, and on one line
 * (a match never spans lines). */
export function bodyNeedleReady(needle: string): boolean {
  return Array.from(needle).length >= BODY_QUERY_MIN && !needle.includes("\n")
}

export interface SessionBodySearchOptions {
  signal?: AbortSignal
  /** The results so far, at most every {@link PROGRESS_MS} while it runs. */
  onProgress?: (results: SessionBodyResults) => void
  /** Read transcripts through this instead of the disk; nothing is cached. */
  transcriptFs?: TranscriptFs
}

/** A message-text search over the given sessions, in the order given. */
export type SessionBodySearcher = (
  query: string,
  sessionIds: readonly string[],
  options?: Omit<SessionBodySearchOptions, "transcriptFs">
) => Promise<SessionBodyResults>

interface SessionText {
  /** Every replayed cell's text, in order, each starting on a new line. */
  text: string
  /** `text` lowercased without moving any character (=== `text` when lowering changes nothing). */
  lower: string
  /** Where each cell starts in `text`. */
  starts: number[]
  /** When the transcript row each cell came from was written. */
  times: number[]
  /** What it costs the cache, in characters. */
  size: number
}

interface IndexedSession {
  /** The transcript revision everything below was learned from. */
  revision: string
  text?: SessionText
  /** Needles this revision does not contain, oldest first. */
  absent: string[]
}

interface BodyIndex {
  sessions: Map<string, IndexedSession>
  /** Sessions holding text, least recently searched first. */
  held: Set<string>
  chars: number
}

/** One index per sessions directory, shared by every list in the process. */
const indexes = new Map<string, BodyIndex>()

function indexFor(home: string): BodyIndex {
  const dir = path.join(home, SESSIONS_DIR)
  let index = indexes.get(dir)
  if (!index) {
    index = { sessions: new Map(), held: new Set(), chars: 0 }
    indexes.set(dir, index)
  }
  return index
}

function release(index: BodyIndex, sessionId: string): void {
  const entry = index.sessions.get(sessionId)
  if (!entry?.text) return
  index.chars -= entry.text.size
  entry.text = undefined
  index.held.delete(sessionId)
}

function hold(index: BodyIndex, sessionId: string, entry: IndexedSession, text: SessionText): void {
  // A transcript larger than the whole cache is read each time it is searched.
  if (text.size > BODY_CACHE_CHARS) return
  entry.text = text
  index.held.add(sessionId)
  index.chars += text.size
  for (const oldest of index.held) {
    if (index.chars <= BODY_CACHE_CHARS) break
    release(index, oldest)
  }
}

/** Drop what the index knows about one session (it was deleted). */
export function forgetSessionBody(home: string, sessionId: string): void {
  const index = indexes.get(path.join(home, SESSIONS_DIR))
  if (!index) return
  release(index, sessionId)
  index.sessions.delete(sessionId)
}

/** Characters of conversation text the index holds for a home (tests). */
export function __sessionBodyCacheCharsForTesting(home: string): number {
  return indexes.get(path.join(home, SESSIONS_DIR))?.chars ?? 0
}

/** Forget every index (tests simulate a fresh process). */
export function __resetSessionBodyIndexForTesting(): void {
  indexes.clear()
}

/**
 * `text` lowercased so that an offset in one is the same offset in the other.
 * The rare characters whose lowercase is longer (U+0130 "İ") stay as they are.
 */
function lowerAligned(text: string): string {
  const lower = text.toLowerCase()
  if (lower.length === text.length) return lower
  let aligned = ""
  for (const char of text) {
    const folded = char.toLowerCase()
    aligned += folded.length === char.length ? folded : char
  }
  return aligned
}

/** The replay's markers say what a transcript lacks; they are not its text. */
const withoutMarkers = () => ""

/** The transcript row a replayed cell came from: its id is `r<row>` or `r<row>.<n>`. */
function rowOf(cellId: string): number {
  const match = /^r(\d+)/.exec(cellId)
  return match ? Number(match[1]) : 0
}

/**
 * Collect a transcript's searchable text — its replayed cells as Ctrl+F reads
 * them — yielding between batches of rows and of cells.
 */
function* readText(batches: Iterable<TranscriptEntry[]>): Generator<void, SessionText> {
  const timestamps: number[] = []
  const cells = yield* replayTranscriptBatches(
    batches,
    { t: withoutMarkers, collapseTools: true },
    timestamps
  )
  const texts: string[] = []
  const starts: number[] = []
  const times: number[] = []
  let offset = 0
  for (const cell of cells) {
    const cellText = cellToText(cell)
    starts.push(offset)
    times.push(timestamps[rowOf(cell.id)] ?? 0)
    texts.push(cellText)
    offset += cellText.length + 1
    if (texts.length % ITEMS_PER_STEP === 0) yield
  }
  const text = texts.join("\n")
  const lower = lowerAligned(text)
  const size = text.length + (lower === text ? 0 : lower.length) + starts.length * CELL_COST
  return { text, lower, starts, times, size }
}

/** One line of untrusted text, safe to paint. */
function paintable(text: string): string {
  return sanitizeTerminalText(text).replace(/\n/g, " ")
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff

/** A session's first match, before it is labeled with the session. */
type FirstMatch = Omit<SessionBodyMatch, "sessionId">

/** The first match of `needle` in a session's text, and how many lines match. */
function firstMatch(body: SessionText, needle: string): FirstMatch | undefined {
  const { text, lower, starts, times } = body
  let first = -1
  let count = 0
  for (let at = lower.indexOf(needle); at !== -1;) {
    if (first === -1) first = at
    count++
    // One hit per line: resume after the end of this line.
    const end = lower.indexOf("\n", at + needle.length)
    at = end === -1 ? -1 : lower.indexOf(needle, end + 1)
  }
  if (first === -1) return undefined
  // The cell holding the match: the last one starting at or before it.
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >>> 1
    if (starts[mid] <= first) low = mid
    else high = mid - 1
  }
  const lineStart = text.lastIndexOf("\n", first - 1) + 1
  const newline = text.indexOf("\n", first)
  const lineEnd = newline === -1 ? text.length : newline
  const matchEnd = first + needle.length
  let from = Math.max(lineStart, first - SNIPPET_BEFORE)
  let to = Math.min(lineEnd, matchEnd + SNIPPET_AFTER)
  // Never cut a character in half.
  if (from > lineStart && isLowSurrogate(text.charCodeAt(from))) from++
  if (to < lineEnd && isHighSurrogate(text.charCodeAt(to - 1))) to--
  const before = paintable(text.slice(from, first))
  const hit = paintable(text.slice(first, matchEnd))
  return {
    count,
    at: times[low],
    snippet: before + hit + paintable(text.slice(matchEnd, to)),
    column: before.length,
    length: hit.length,
    cutBefore: from > lineStart,
    cutAfter: to < lineEnd,
  }
}

/** Note a needle the session lacks, so a longer query skips it unread. */
function remember(
  entry: IndexedSession | undefined,
  needle: string,
  match: FirstMatch | undefined
): FirstMatch | undefined {
  if (match === undefined && entry) {
    entry.absent.push(needle)
    if (entry.absent.length > ABSENT_KEPT) entry.absent.shift()
  }
  return match
}

interface SearchContext {
  home: string
  needle: string
  index: BodyIndex | undefined
  reader: TranscriptFs
}

function* searchSession(
  context: SearchContext,
  sessionId: string
): Generator<void, FirstMatch | undefined> {
  const { home, needle, index, reader } = context
  const file = sessionTranscriptPath(home, sessionId)
  let entry: IndexedSession | undefined
  if (index) {
    const revision = tryTranscriptRevision(file)
    if (revision === undefined) {
      // No transcript: never saved (incognito, nothing sent yet) or deleted.
      forgetSessionBody(home, sessionId)
      return undefined
    }
    entry = index.sessions.get(sessionId)
    if (entry?.revision !== revision) {
      release(index, sessionId)
      entry = { revision, absent: [] }
      index.sessions.set(sessionId, entry)
    }
    if (entry.absent.some((known) => needle.includes(known))) return undefined
    if (entry.text) {
      index.held.delete(sessionId)
      index.held.add(sessionId)
      return remember(entry, needle, firstMatch(entry.text, needle))
    }
  }
  let text: SessionText
  try {
    text = yield* readText(transcriptBatches(home, sessionId, reader))
    if (index && entry) {
      // A pending read can finish on an unlinked inode. Never reinsert text
      // after deletion or charge the cache twice for concurrent searches.
      if (index.sessions.get(sessionId) !== entry) return undefined
      if (tryTranscriptRevision(file) !== entry.revision) {
        forgetSessionBody(home, sessionId)
        return undefined
      }
      if (!entry.text) hold(index, sessionId, entry, text)
    }
  } catch {
    // An unreadable transcript must not end the search of every other one.
    if (index && index.sessions.get(sessionId) === entry) forgetSessionBody(home, sessionId)
    return undefined
  }
  return remember(entry, needle, firstMatch(text, needle))
}

interface SearchHit {
  match: SessionBodyMatch
  entry: IndexedSession | undefined
}

function* scanBodies(
  context: SearchContext,
  sessionIds: readonly string[],
  found: SearchHit[],
  progress: { scanned: number }
): Generator<void, void> {
  const { home, index } = context
  const dir = path.join(home, SESSIONS_DIR)
  const started = index && tryTranscriptRevision(dir)
  for (const sessionId of sessionIds) {
    yield
    const match = yield* searchSession(context, sessionId)
    progress.scanned++
    if (match)
      found.push({ match: { sessionId, ...match }, entry: context.index?.sessions.get(sessionId) })
  }
  // Another terminal cannot invalidate our in-memory entries directly.
  if (index && tryTranscriptRevision(dir) !== started) {
    for (const {
      match: { sessionId },
      entry,
    } of found) {
      if (
        entry &&
        index.sessions.get(sessionId) === entry &&
        tryTranscriptRevision(sessionTranscriptPath(home, sessionId)) !== entry.revision
      ) {
        forgetSessionBody(home, sessionId)
      }
      yield
    }
  }
}

/**
 * Search what the given sessions said for `query`, in their order, one
 * match per session. Rejects with the signal's reason once aborted. A query
 * too short to search ({@link bodyNeedleReady}) searches nothing.
 */
export async function searchSessionBodies(
  home: string,
  query: string,
  sessionIds: readonly string[],
  options: SessionBodySearchOptions = {}
): Promise<SessionBodyResults> {
  const needle = bodySearchNeedle(query)
  if (!bodyNeedleReady(needle)) {
    return { query: needle, matches: [], scanned: 0, total: 0, done: true }
  }
  const context: SearchContext = {
    home,
    needle,
    index: options.transcriptFs ? undefined : indexFor(home),
    reader: options.transcriptFs ?? realTranscriptFs,
  }
  const found: SearchHit[] = []
  // A later slice can outlive the session that produced an earlier match.
  const currentMatches = () =>
    found
      .filter(({ match, entry }) => context.index?.sessions.get(match.sessionId) === entry)
      .map(({ match }) => match)
  const progress = { scanned: 0 }
  const total = sessionIds.length
  let reported = performance.now()
  await runSliced(scanBodies(context, sessionIds, found, progress), options.signal, () => {
    if (!options.onProgress) return
    const now = performance.now()
    if (now - reported < PROGRESS_MS) return
    reported = now
    options.onProgress({
      query: needle,
      matches: currentMatches(),
      scanned: progress.scanned,
      total,
      done: false,
    })
  })
  return { query: needle, matches: currentMatches(), scanned: progress.scanned, total, done: true }
}

/**
 * A match's snippet laid into `width` columns with the match in view: some
 * of the line before it (at most a third of the width), then as much after
 * as fits. An ellipsis marks text cut from either side.
 */
export function fitSnippet(
  match: Pick<SessionBodyMatch, "snippet" | "column" | "cutBefore" | "cutAfter">,
  width: number
): string {
  if (width <= 0) return ""
  const { snippet, column } = match
  const lead = Math.floor(width / 3)
  let start = column
  let used = 0
  const before = graphemeSegments(snippet.slice(0, column))
  for (let i = before.length - 1; i >= 0; i--) {
    const cluster = before[i]!.segment
    const w = stringWidth(cluster)
    if (used + w > lead) break
    used += w
    start -= cluster.length
  }
  const shown = (start > 0 || match.cutBefore ? "…" : "") + snippet.slice(start)
  const fitted = truncateToWidth(shown, width)
  // The line goes on past the snippet: say so, within the width.
  return fitted === shown && match.cutAfter ? truncateToWidth(shown + "…", width) : fitted
}

/**
 * When a match was written, short enough for a list row: the time for today,
 * the day for this year, the date before that.
 */
export function formatHitWhen(at: number, locale: CliLocale | undefined, now = Date.now()): string {
  const date = new Date(at)
  const today = new Date(now)
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
  }
  if (date.getFullYear() === today.getFullYear()) {
    return date.toLocaleDateString(locale, { month: "short", day: "numeric" })
  }
  return date.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" })
}
