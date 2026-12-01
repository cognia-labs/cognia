/**
 * Resident search corpus — the whole of Phase A's "index".
 *
 * The chain of reasoning that lands here:
 *
 *  1. Result rows must highlight the match, so the search must produce character
 *     offsets. Only comparing against the real text yields those.
 *  2. So the text has to be reachable on the query path regardless.
 *  3. Once the text is reachable, `String.prototype.indexOf` over a few large
 *     concatenated strings is the fastest thing available — V8 searches at
 *     roughly 1-5 GB/s, so tens of MB scan in tens of milliseconds, well inside
 *     a debounced keystroke and faster than an IndexedDB index probe.
 *  4. Therefore an inverted index would add consistency machinery, a backfill of
 *     derived data, and 2-3x storage to make step 3 slower.
 *
 * A fixed-width fingerprint (hash each n-gram into m buckets, store the set
 * buckets) was designed and rejected on arithmetic: entries per message are
 * min(grams, m) while selectivity needs m >> grams. At m = 64 a 200-gram message
 * lights 64·(1-(63/64)^200) ≈ 61 buckets, so a two-gram query admits ≈ (61/64)²
 * ≈ 91% of all messages as candidates — a full scan wearing an index's clothes.
 * Raising m restores selectivity and puts the entry count straight back to
 * ~grams-per-message.
 *
 * Rows are held newest-first because that is the order results are wanted in and
 * because it makes `limit` a genuine early exit: a query with enough recent hits
 * never touches older text. History evicted past {@link RESIDENT_MESSAGE_CAP} is
 * reached through `scanOlderChatSearchText`, bounded by `oldestResidentAt`.
 *
 * Phase B, if measurement demands it, adds a `*grams` column to the same table as
 * a session-level prefilter. Nothing here has to change for that.
 */

import type { ChatSearchBoundary, ChatSearchTextRow } from "@/lib/db/chat-search-text"
import { findOccurrences } from "@/lib/chat/message-search"
import { isCapacitor } from "@/lib/platform/detect"

/**
 * Messages kept in memory on desktop.
 *
 * CJK text is two bytes per character in V8, so this cap is the memory knob:
 * 30k messages averaging ~400 chars is ~12M chars ≈ 24MB, doubling for two-byte
 * strings.
 */
export const RESIDENT_MESSAGE_CAP = 30_000

/**
 * Messages kept in memory on mobile WebViews (Capacitor).
 *
 * iOS WKWebView and Android WebView run under strict per-process memory limits;
 * 3k messages keeps the resident haystack under ~2.4–4.8 MiB while older
 * history remains searchable through `scanOlderChatSearchText`.
 */
export const MOBILE_RESIDENT_MESSAGE_CAP = 3_000

/** Runtime-appropriate resident cap (3k on Capacitor mobile, 30k on desktop/web). */
export function defaultResidentMessageCap(): number {
  return isCapacitor() ? MOBILE_RESIDENT_MESSAGE_CAP : RESIDENT_MESSAGE_CAP
}

/** Target size of one concatenated haystack chunk. */
export const CHUNK_TARGET_CHARS = 4_000_000

/** Maximum head-chunk size before `fold` prepends a fresh chunk instead of rewriting chunk 0. */
const HEAD_CHUNK_MAX_CHARS = 65_536

/** Maximum chunk count before `fold` coalesces chunks back into target-sized haystacks. */
const MAX_CHUNKS_BEFORE_COMPACT = 24

/**
 * Row separator inside a chunk.
 *
 * NUL, written as an escape so this file stays ASCII — a literal control byte
 * makes ripgrep treat the whole module as binary and silently drop it from
 * every future search.
 *
 * It is stripped from both projected text and queries, so a match can never
 * straddle two messages and be attributed to one that never contained it. A
 * printable separator (a space, say) would let `"alpha bravo"` find the join of
 * two adjacent messages; the per-row re-verification below would reject it, but
 * only after paying for the candidate.
 */
const SEPARATOR = "\u0000"

export interface CorpusHit {
  row: ChatSearchTextRow
  /** Offset of the first match **within `row.text`**. */
  at: number
  /** Occurrences inside this row. */
  count: number
}

export interface BuildCorpusOptions {
  residentCap?: number
  chunkTargetChars?: number
}

/** Ratio of tombstoned rows that triggers a chunk rebuild. */
const COMPACT_THRESHOLD = 0.5

interface Chunk {
  /** Lower-cased `text` of each member, NUL-separated. */
  haystack: string
  /** `starts[i]` is where member `i`'s text begins in `haystack`. */
  starts: number[]
  rows: ChatSearchTextRow[]
  /** Member indices within `rows` that were deleted or replaced. */
  dead: Set<number>
}

/**
 * Strip characters that would break the separator invariant. Length-preserving,
 * so offsets computed on the sanitized body still address `row.text`.
 */
function sanitize(text: string): string {
  return text.includes(SEPARATOR) ? text.replaceAll(SEPARATOR, " ") : text
}

function buildChunk(rows: readonly ChatSearchTextRow[]): Chunk {
  const parts: string[] = []
  const starts: number[] = []
  let at = 0
  for (const row of rows) {
    const body = sanitize(row.text).toLowerCase()
    starts.push(at)
    parts.push(body)
    at += body.length + SEPARATOR.length
  }
  return { haystack: parts.join(SEPARATOR), starts, rows: [...rows], dead: new Set() }
}

/** Index of the member owning `offset`. `starts` is ascending. */
function memberAt(starts: number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo
}

/**
 * Newest-first ordering. `messageId` breaks a tie so two rows minted in the
 * same millisecond order deterministically rather than by insertion accident.
 */
function compareNewestFirst(a: ChatSearchTextRow, b: ChatSearchTextRow): number {
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt
  return a.messageId < b.messageId ? 1 : a.messageId > b.messageId ? -1 : 0
}

/** Merge two newest-first lists into one, in O(n). */
function mergeNewestFirst(
  a: readonly ChatSearchTextRow[],
  b: readonly ChatSearchTextRow[]
): ChatSearchTextRow[] {
  const out: ChatSearchTextRow[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    out.push(compareNewestFirst(a[i], b[j]) <= 0 ? a[i++] : b[j++])
  }
  while (i < a.length) out.push(a[i++])
  while (j < b.length) out.push(b[j++])
  return out
}

class ResidentCorpus {
  private chunks: Chunk[] = []
  private idLocations = new Map<string, { chunk: Chunk; index: number }>()
  private totalRows = 0
  private totalDead = 0
  private liveChars = 0
  private readonly residentCap: number
  private readonly chunkTargetChars: number

  constructor(rows: readonly ChatSearchTextRow[], options: BuildCorpusOptions = {}) {
    this.residentCap = options.residentCap ?? defaultResidentMessageCap()
    this.chunkTargetChars = options.chunkTargetChars ?? CHUNK_TARGET_CHARS
    this.reset(rows.slice(0, this.residentCap))
  }

  private reset(rows: readonly ChatSearchTextRow[]): void {
    this.chunks = []
    this.idLocations.clear()
    this.totalRows = 0
    this.totalDead = 0
    this.liveChars = 0
    let batch: ChatSearchTextRow[] = []
    let chars = 0
    const pushBatch = (entries: readonly ChatSearchTextRow[]) => {
      const chunk = buildChunk(entries)
      this.chunks.push(chunk)
      this.indexChunk(chunk)
    }
    for (const row of rows) {
      batch.push(row)
      chars += row.text.length
      if (chars >= this.chunkTargetChars) {
        pushBatch(batch)
        batch = []
        chars = 0
      }
    }
    if (batch.length > 0) pushBatch(batch)
  }

  private indexChunk(chunk: Chunk): void {
    this.totalRows += chunk.rows.length
    for (let i = 0; i < chunk.rows.length; i++) {
      const row = chunk.rows[i]
      this.idLocations.set(row.messageId, { chunk, index: i })
      this.liveChars += row.text.length
    }
  }

  private tombstoneId(id: string): boolean {
    const loc = this.idLocations.get(id)
    if (!loc) return false
    loc.chunk.dead.add(loc.index)
    this.idLocations.delete(id)
    this.totalDead += 1
    this.liveChars -= loc.chunk.rows[loc.index].text.length
    return true
  }

  private newestLiveRow(): ChatSearchTextRow | null {
    for (const chunk of this.chunks) {
      for (let i = 0; i < chunk.rows.length; i++) {
        if (!chunk.dead.has(i)) return chunk.rows[i]
      }
    }
    return null
  }

  private evictTailToCap(): void {
    while (this.idLocations.size > this.residentCap && this.chunks.length > 0) {
      const tail = this.chunks[this.chunks.length - 1]
      let evicted = false
      for (let j = tail.rows.length - 1; j >= 0; j--) {
        if (tail.dead.has(j)) continue
        const row = tail.rows[j]
        tail.dead.add(j)
        this.idLocations.delete(row.messageId)
        this.totalDead += 1
        this.liveChars -= row.text.length
        evicted = true
        if (this.idLocations.size <= this.residentCap) break
      }
      if (tail.dead.size === tail.rows.length) {
        this.chunks.pop()
        this.totalRows -= tail.rows.length
        this.totalDead -= tail.dead.size
      } else if (!evicted) {
        break
      }
    }
  }

  /** Live rows, newest-first. */
  private liveRows(): ChatSearchTextRow[] {
    const out: ChatSearchTextRow[] = []
    for (const chunk of this.chunks) {
      for (let i = 0; i < chunk.rows.length; i++) {
        if (!chunk.dead.has(i)) out.push(chunk.rows[i])
      }
    }
    return out
  }

  get size(): number {
    return this.idLocations.size
  }

  /** Characters of live text. Excludes bodies awaiting compaction. */
  get chars(): number {
    return this.liveChars
  }

  /**
   * Characters actually scanned per query, tombstoned bodies included.
   *
   * Distinct from `chars` on purpose: this is what compaction reduces, and the
   * only way a test can prove compaction happened rather than assuming it.
   */
  get haystackChars(): number {
    let n = 0
    for (const chunk of this.chunks) n += chunk.haystack.length
    return n
  }

  /**
   * Composite `(createdAt, messageId)` cursor of the oldest resident row, or
   * `null` when nothing is resident. Callers pass this to `scanOlderChatSearchText`
   * so same-millisecond rows evicted past `residentCap` are never skipped.
   */
  get oldestResidentCursor(): ChatSearchBoundary | null {
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const chunk = this.chunks[i]
      const rows = chunk.rows
      for (let j = rows.length - 1; j >= 0; j--) {
        if (!chunk.dead.has(j)) {
          return { createdAt: rows[j].createdAt, messageId: rows[j].messageId }
        }
      }
    }
    return null
  }

  /**
   * `createdAt` of the oldest resident row, or `null` when nothing is resident.
   */
  get oldestResidentAt(): number | null {
    return this.oldestResidentCursor?.createdAt ?? null
  }

  /**
   * Walk matching rows newest-first, calling `visit` for each match until
   * `visit` returns `false` or the resident corpus is exhausted.
   *
   * Returns `true` when `visit` stopped the scan early, `false` when the full
   * resident corpus was traversed.
   */
  searchMatching(
    needle: string,
    visit: (hit: CorpusHit) => boolean,
    resume?: { chunkIndex: number; offset: number }
  ): { stoppedEarly: boolean; next?: { chunkIndex: number; offset: number } } {
    const trimmed = needle.trim().replaceAll(SEPARATOR, "").toLowerCase()
    if (!trimmed) return { stoppedEarly: false }

    const startChunk = resume?.chunkIndex ?? 0
    for (let ci = startChunk; ci < this.chunks.length; ci++) {
      const chunk = this.chunks[ci]
      if (chunk.dead.size === chunk.rows.length) continue
      let from = ci === startChunk ? (resume?.offset ?? 0) : 0
      for (;;) {
        const found = chunk.haystack.indexOf(trimmed, from)
        if (found === -1) break
        const member = memberAt(chunk.starts, found)
        const row = chunk.rows[member]
        // Skip past this member either way: its occurrences are counted in one
        // pass below, so re-entering it would double-count.
        from = chunk.starts[member] + row.text.length + SEPARATOR.length
        if (chunk.dead.has(member)) continue
        const occurrences = findOccurrences(sanitize(row.text).toLowerCase(), trimmed)
        // Zero is reachable: the raw hit may have straddled the separator.
        if (occurrences.length === 0) continue
        if (visit({ row, at: occurrences[0], count: occurrences.length }) === false) {
          return { stoppedEarly: true, next: { chunkIndex: ci, offset: from } }
        }
      }
    }
    return { stoppedEarly: false }
  }

  /**
   * Rows whose text contains `needle`, newest-first, at most `limit` of them.
   *
   * One hit per row with an occurrence count, not one per occurrence: the caller
   * ranks and renders messages, and a common word would otherwise produce a
   * result list proportional to the corpus rather than to the answer.
   */
  search(needle: string, limit: number): CorpusHit[] {
    if (limit <= 0) return []
    const hits: CorpusHit[] = []
    this.searchMatching(needle, (hit) => {
      hits.push(hit)
      return hits.length < limit
    })
    return hits
  }

  /**
   * Fold projections into the corpus, keeping it newest-first.
   *
   * Re-adding a `messageId` replaces it rather than duplicating, mirroring the
   * idempotent Dexie write — a message re-projected by a second WebView must not
   * appear twice in the result list.
   *
   * Streaming/new-turn batches (where every incoming row is newer than the
   * remaining head of the corpus) take an O(k) append-only head-chunk path so a
   * single turn never re-concatenates a multi-megabyte resident corpus.
   * Back-dated imports still merge by `createdAt` so `oldestResidentAt` stays
   * exact for `scanOlderChatSearchText`.
   */
  fold(rows: readonly ChatSearchTextRow[]): void {
    if (rows.length === 0) return
    const deduped = new Map<string, ChatSearchTextRow>()
    for (const row of rows) deduped.set(row.messageId, row)
    const incoming = [...deduped.values()].sort(compareNewestFirst)
    if (incoming.length === 0) return

    for (const row of incoming) {
      this.tombstoneId(row.messageId)
    }

    const newestLive = this.newestLiveRow()
    const oldestIncoming = incoming[incoming.length - 1]
    const fitsAtHead = newestLive === null || compareNewestFirst(oldestIncoming, newestLive) <= 0

    if (!fitsAtHead) {
      this.reset(mergeNewestFirst(incoming, this.liveRows()).slice(0, this.residentCap))
      return
    }

    if (this.chunks.length === 0) {
      this.reset(incoming.slice(0, this.residentCap))
      return
    }

    const head = this.chunks[0]
    const headMaxChars = Math.min(HEAD_CHUNK_MAX_CHARS, this.chunkTargetChars)
    const incomingChars = incoming.reduce((sum, r) => sum + r.text.length, 0)
    if (head.haystack.length + incomingChars <= headMaxChars) {
      const headLive: ChatSearchTextRow[] = []
      for (let i = 0; i < head.rows.length; i++) {
        if (!head.dead.has(i)) {
          headLive.push(head.rows[i])
          this.liveChars -= head.rows[i].text.length
        }
      }
      this.totalRows -= head.rows.length
      this.totalDead -= head.dead.size
      const mergedHead = buildChunk(mergeNewestFirst(incoming, headLive))
      this.chunks[0] = mergedHead
      this.indexChunk(mergedHead)
    } else {
      const prepended = buildChunk(incoming)
      this.chunks.unshift(prepended)
      this.indexChunk(prepended)
    }

    this.evictTailToCap()
    if (
      this.chunks.length > MAX_CHUNKS_BEFORE_COMPACT ||
      (this.totalRows > 0 && this.totalDead / this.totalRows >= COMPACT_THRESHOLD)
    ) {
      this.reset(this.liveRows().slice(0, this.residentCap))
    }
  }

  /** Forget messages that were deleted or truncated away. */
  remove(ids: readonly string[]): void {
    if (ids.length === 0) return
    let changed = false
    for (const id of ids) {
      if (this.tombstoneId(id)) changed = true
    }
    if (!changed) return
    // Rebuild once the dead outweigh the living, so removed text stops being
    // scanned on every query.
    if (this.totalRows > 0 && this.totalDead / this.totalRows >= COMPACT_THRESHOLD) {
      this.reset(this.liveRows())
    }
  }
}

export type Corpus = ResidentCorpus

/**
 * Build a corpus from rows in **newest-first** order — the order
 * `loadNewestChatSearchText` returns.
 */
export function buildCorpus(
  rows: readonly ChatSearchTextRow[],
  options: BuildCorpusOptions = {}
): Corpus {
  return new ResidentCorpus(rows, options)
}
