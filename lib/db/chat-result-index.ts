/**
 * Chat result index — one lean row per thing a turn PRODUCED.
 *
 * A sibling of `lib/db/chat-search-text.ts` and built on the same three rules,
 * for the same reasons: one lean row per item, never `parts`; derived data that
 * can be dropped and rebuilt at any moment; written idempotently by primary key
 * so several Tauri WebViews against one IndexedDB overwrite rather than
 * duplicate.
 *
 * It exists because the search projection deliberately drops tool OUTPUTS
 * (`lib/chat/search/project-text.ts` says why), which makes "the thing that
 * came out of the other conversation" the one thing chat history cannot find.
 * Search wants the prose; reuse wants the result. Two questions, two
 * projections — widening the first to answer the second would bury real prose
 * under tool logs in a corpus that has to stay resident.
 *
 * What is stored is a HANDLE plus a preview, never the output itself: a single
 * file read is tens of KB, and this table is enumerated by recency for the `^`
 * picker. The body is read back from the owning message at pick time, which is
 * also what keeps the row correct when the message is edited.
 */

import type { StoredMessage } from "@cognia/agent-config-types"

import { isToolPart, readToolOutput } from "@/lib/chat/mentions/tool-output-text"
import { normalizeToolName } from "@/lib/chat/tool-summary"
import { getDb } from "./schema"

/**
 * What produced the result. One member, on purpose.
 *
 * An artifact and a canvas document are also things a turn produces, and both
 * are deliberately NOT here. Their message parts carry a POINTER — an
 * `artifactId` plus a title snapshot (`lib/chat/parts-extensions.ts`) — while
 * the body lives in `useArtifactStore` / `useCanvasStore`, where `@artifact:`
 * already reads it live. Indexing them would put one document behind two doors
 * with two different bodies, and the stale one would be the one inlined into a
 * prompt.
 *
 * A tool output has no other door. That absence is the entire reason this table
 * exists, and it is what the column is discriminating between — so it is
 * declared as a union rather than dropped, and a second member has to arrive
 * with a body the index can actually be the source of.
 */
export type ChatResultKind = "tool"

/** Characters of the output kept on the row for matching and for the row's second line. */
export const RESULT_PREVIEW_MAX_CHARS = 400

/**
 * Characters of the title kept on the row.
 *
 * A title is a label — the file read, the command run — but it is lifted from
 * the tool's input, and a `prompt` or a heredoc command can be tens of KB. Kept
 * whole, it was stored twice (title and haystack) and shipped whole to a paired
 * device with every candidate list.
 */
export const RESULT_TITLE_MAX_CHARS = 200

export interface ChatResultIndexRow {
  /** `${messageId}:${partIndex}` — stable across re-projection of one message. */
  resultId: string
  messageId: string
  sessionId: string
  /** `""` for pre-isolation rows, never `undefined` — see `ChatSearchTextRow`. */
  projectId: string
  createdAt: number
  kind: ChatResultKind
  /** Tool name, artifact type, or canvas — what this result IS. */
  toolName: string
  /** What it is called: a file path, an artifact title, a command. */
  title: string
  /** Clamped excerpt. The full body is re-read from the message on pick. */
  preview: string
  /**
   * UTF-8 size of the whole output's text, before the reference cap — so a row
   * can say how big the result is, not how much of it a reference carries.
   */
  bytes: number
  /** Pre-lowercased haystack (`toolName` + `title` + `preview`). */
  searchText: string
}

/** Descending-backfill bookkeeping, mirroring `chatSearchState`. */
export interface ChatResultIndexStateRow {
  id: "singleton"
  oldestProjectedAt: number | null
  oldestProjectedId: string | null
  complete: boolean
  updatedAt: number
}

export const DEFAULT_CHAT_RESULT_INDEX_STATE: ChatResultIndexStateRow = {
  id: "singleton",
  oldestProjectedAt: null,
  oldestProjectedId: null,
  complete: false,
  updatedAt: 0,
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/**
 * The most name-like string in a tool's input.
 *
 * A result is recognised by what it was ABOUT — the file that was read, the
 * command that was run — not by the tool that produced it, because a session
 * holds dozens of `Read` results and one of `Read /etc/hosts`.
 */
const TITLE_KEYS = [
  "file_path",
  "filePath",
  "path",
  "command",
  "pattern",
  "query",
  "url",
  "notebook_path",
  "prompt",
] as const

function titleFromInput(input: unknown): string {
  if (typeof input === "string") return input
  if (!isObject(input)) return ""
  for (const key of TITLE_KEYS) {
    const value = input[key]
    if (typeof value === "string" && value) return value
  }
  return ""
}

function clampFlat(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}

function row(input: Omit<ChatResultIndexRow, "searchText">): ChatResultIndexRow {
  return {
    ...input,
    searchText: `${input.toolName} ${input.title} ${input.preview}`.toLocaleLowerCase(),
  }
}

/**
 * Every result one message produced.
 *
 * Indexed by position in `parts`, so re-projecting a message overwrites its own
 * rows rather than accumulating them. A tool call still running produces
 * nothing: a result you cannot read is not a result you can reuse, and offering
 * it would stage an empty chip.
 */
export function projectMessageResults(message: StoredMessage): ChatResultIndexRow[] {
  const parts = message.parts
  if (!Array.isArray(parts)) return []
  const out: ChatResultIndexRow[] = []
  const base = {
    messageId: message.id,
    sessionId: message.sessionId,
    projectId: message.projectId ?? "",
    createdAt: message.createdAt,
  }
  for (const [index, raw] of parts.entries()) {
    // The AI SDK's `UIMessagePart` union does not describe this repo's own part
    // types, so every consumer reads them through a record view — the same cast
    // `message-renderer.tsx` makes before dispatching on `type`.
    const part = raw as unknown as Record<string, unknown>
    if (!isObject(part) || !isToolPart(part)) continue
    const output = readToolOutput(part)
    if (!output.text) continue
    const toolName = normalizeToolName(part as never)
    out.push(
      row({
        ...base,
        resultId: `${message.id}:${index}`,
        kind: "tool",
        toolName,
        title: clampFlat(titleFromInput(part.input), RESULT_TITLE_MAX_CHARS) || toolName,
        preview: clampFlat(output.text, RESULT_PREVIEW_MAX_CHARS),
        bytes: output.bytes,
      })
    )
  }
  return out
}

export async function putChatResultRows(rows: readonly ChatResultIndexRow[]): Promise<void> {
  if (rows.length === 0) return
  await getDb().chatResultIndex.bulkPut(rows as ChatResultIndexRow[])
}

export async function deleteChatResultsForMessages(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  const db = getDb()
  // Keyed by `${messageId}:${index}`, so a message's rows are found by its
  // `messageId` index rather than by reconstructing every possible key.
  const keys = await db.chatResultIndex
    .where("messageId")
    .anyOf(ids as string[])
    .primaryKeys()
  if (keys.length > 0) await db.chatResultIndex.bulkDelete(keys as string[])
}

export async function deleteChatResultsForSession(sessionId: string): Promise<void> {
  await getDb().chatResultIndex.where("sessionId").equals(sessionId).delete()
}

/**
 * Reconcile one session's result rows against a freshly-read message list.
 *
 * Whole-session, like `reprojectSession`, and for the identical reason: edits
 * and truncation REMOVE messages, and an append-only index would keep offering
 * a result whose message no longer renders.
 */
export async function reconcileSessionResults(
  sessionId: string,
  messages: readonly StoredMessage[]
): Promise<{ written: ChatResultIndexRow[]; removed: string[] }> {
  const db = getDb()
  const written = messages.flatMap((message) => projectMessageResults(message))
  const existing = (await db.chatResultIndex
    .where("sessionId")
    .equals(sessionId)
    .primaryKeys()) as string[]
  const keep = new Set(written.map((r) => r.resultId))
  const removed = existing.filter((id) => !keep.has(id))
  if (removed.length > 0) await db.chatResultIndex.bulkDelete(removed)
  await putChatResultRows(written)
  return { written, removed }
}

export async function getChatResultIndexState(): Promise<ChatResultIndexStateRow> {
  const row = await getDb().chatResultIndexState.get("singleton")
  return row ?? DEFAULT_CHAT_RESULT_INDEX_STATE
}

export async function setChatResultIndexState(
  patch: Partial<Omit<ChatResultIndexStateRow, "id" | "updatedAt">>
): Promise<void> {
  const current = await getChatResultIndexState()
  await getDb().chatResultIndexState.put({
    ...current,
    ...patch,
    id: "singleton",
    updatedAt: Date.now(),
  })
}

/** A position in the newest-first walk: the last row a page returned. */
export interface ChatResultCursor {
  createdAt: number
  resultId: string
}

export interface ChatResultPageQuery {
  /** Matched pre-lowercased against each row's `searchText`; empty lists the newest. */
  needle?: string
  /** Rows to return, at most. */
  limit: number
  /**
   * Which matching rows the caller may use, decided page by page INSIDE the
   * walk. Filtering after a fixed-size read let newer rows the caller would
   * drop (another workspace, a subagent transcript) fill the read and hide
   * the one row it wanted.
   */
  accept?: (
    rows: readonly ChatResultIndexRow[]
  ) => readonly ChatResultIndexRow[] | Promise<readonly ChatResultIndexRow[]>
  /** Start strictly older than this position (a previous page's `next`). */
  before?: ChatResultCursor
  /** Only rows created at or after this instant; the walk stops at the first older row. */
  after?: number
  /**
   * Only this conversation's rows, read as its range of `[sessionId+createdAt]`
   * rather than a walk of every newer result down to it.
   */
  sessionId?: string
  /** Rows read before the walk gives up and says so. */
  scanLimit?: number
  /**
   * End a full page on an instant boundary: keep the rest of the rows that
   * share the last row's `createdAt`, and resume strictly before it. For a
   * caller that pages by timestamp — several results of one message share its
   * instant, and a page ending inside them would make the next one either skip
   * or repeat them.
   */
  wholeInstants?: boolean
  signal?: AbortSignal
}

/**
 * Why fewer than `limit` rows came back although more might match:
 * the scan budget ran out, or the walk reached the oldest row while the
 * backfill has not projected older history yet.
 */
export type ChatResultShortfall = "scan-budget" | "indexing"

export interface ChatResultPage {
  rows: ChatResultIndexRow[]
  /** Where an older page starts. Absent once the walk has passed every row it could match. */
  next?: ChatResultCursor
  shortfall?: ChatResultShortfall
}

/** Rows read per step of the walk. */
const RESULT_WALK_PAGE = 200

/** Default bound on rows read by one search, so a needle matching nothing stays cheap. */
export const RESULT_SCAN_LIMIT = 5_000

/**
 * Newest results matching `needle` that `accept` keeps, newest first.
 *
 * One reader for the `^` picker, the agent's history tool and a paired
 * device's host query. It walks `[createdAt+resultId]` — a total order, since
 * several results routinely share a millisecond — and stops as soon as the
 * page is full, so a matching recent result never costs a walk of the whole
 * history. Where it stopped is returned as `next`, so the caller can page on
 * without skipping or repeating a row, and a stop for any reason other than a
 * full page is named in `shortfall` rather than passed off as "nothing more".
 */
export async function searchChatResultPage({
  needle = "",
  limit,
  accept,
  before,
  after,
  sessionId,
  scanLimit = RESULT_SCAN_LIMIT,
  wholeInstants = false,
  signal,
}: ChatResultPageQuery): Promise<ChatResultPage> {
  if (limit <= 0) return { rows: [] }
  const lowered = needle.toLocaleLowerCase()
  const table = getDb().chatResultIndex
  const rows: ChatResultIndexRow[] = []
  let cursor: ChatResultCursor | undefined = before
  let scanned = 0
  // One conversation's range, newest first. Its ties sort by `resultId` as
  // `[createdAt+resultId]` does, but a bound on `[sessionId+createdAt]` cannot
  // split one instant's results, so the range is paged by offset — starting
  // past the rows at `before`'s instant that are not strictly before it.
  const sessionRange = sessionId
    ? () =>
        table
          .where("[sessionId+createdAt]")
          .between(
            [sessionId, after ?? -Infinity],
            [sessionId, before ? before.createdAt : Infinity],
            true,
            true
          )
          .reverse()
    : null
  let offset =
    sessionId && before
      ? await table
          .where("[sessionId+createdAt]")
          .equals([sessionId, before.createdAt])
          .filter((row) => row.resultId >= before.resultId)
          .count()
      : 0
  // The instant a full page is being closed on, with `wholeInstants`.
  let closing: number | undefined
  for (;;) {
    // Closing an instant reads past the budget: the rows left are one
    // message's results, not a walk of the history.
    const want =
      closing === undefined ? Math.min(RESULT_WALK_PAGE, scanLimit - scanned) : RESULT_WALK_PAGE
    if (want <= 0) return { rows, ...(cursor ? { next: cursor } : {}), shortfall: "scan-budget" }
    signal?.throwIfAborted()
    const page = await (
      sessionRange
        ? sessionRange().offset(offset)
        : (cursor
            ? table.where("[createdAt+resultId]").below([cursor.createdAt, cursor.resultId])
            : table.orderBy("[createdAt+resultId]")
          ).reverse()
    )
      .limit(want)
      .toArray()
    signal?.throwIfAborted()
    scanned += page.length
    offset += page.length
    const inRange = after === undefined ? page : page.filter((row) => row.createdAt >= after)
    const matched = lowered ? inRange.filter((row) => row.searchText.includes(lowered)) : inRange
    const kept = accept && matched.length > 0 ? await accept(matched) : matched
    const keptIds = new Set(kept.map((row) => row.resultId))
    for (const row of matched) {
      if (closing !== undefined && row.createdAt < closing) {
        return { rows, next: { createdAt: closing, resultId: "" } }
      }
      if (!keptIds.has(row.resultId)) continue
      rows.push(row)
      if (rows.length >= limit && closing === undefined) {
        if (!wholeInstants) {
          return { rows, next: { createdAt: row.createdAt, resultId: row.resultId } }
        }
        closing = row.createdAt
      }
    }
    if (closing !== undefined) {
      // The history ran out, or reached the floor, inside the instant.
      if (page.length < want || inRange.length < page.length) return { rows }
      if (page[page.length - 1]!.createdAt < closing) {
        return { rows, next: { createdAt: closing, resultId: "" } }
      }
    }
    // Below the floor: everything newer was read, and the backfill (newest
    // first) has necessarily projected it.
    if (inRange.length < page.length) return { rows }
    if (page.length < want) {
      return (await indexStillBackfilling(after)) ? { rows, shortfall: "indexing" } : { rows }
    }
    const last = page[page.length - 1]!
    cursor = { createdAt: last.createdAt, resultId: last.resultId }
  }
}

/**
 * Whether rows older than what the index holds may still arrive.
 *
 * The backfill projects history newest first, so once it is complete — or has
 * reached below `after` — an empty walk means there is nothing more to find.
 */
async function indexStillBackfilling(after: number | undefined): Promise<boolean> {
  const state = await getChatResultIndexState()
  if (state.complete) return false
  return after === undefined || state.oldestProjectedAt === null || state.oldestProjectedAt > after
}

export async function countChatResults(): Promise<number> {
  return getDb().chatResultIndex.count()
}
