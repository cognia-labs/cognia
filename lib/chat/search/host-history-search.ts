/**
 * Host-backed conversation history search for paired devices (`session_history_search`, F16).
 *
 * Companion sync only pulls the 500 newest messages across the entire database
 * (`lib/sync/desktop-sync-source.ts`), so a freshly paired browser or phone has
 * an incomplete local search corpus. On companion profiles (`mobile-companion`
 * and `cloud-companion`), this module queries the paired Host's full indexed
 * search engine over `desktop_writes_bridge`, merges the answer with local
 * results (covering local-only conversations and in-flight streaming rows), and
 * falls back cleanly to local search whenever the Host is offline or predates
 * `session_history_search`.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import type { ChatSearchTextRow } from "@/lib/db/chat-search-text"
import { getDb } from "@/lib/db/schema"
import { isSessionExposed } from "@/lib/chat/session-exposure"
import { preparePairedHistory } from "@/lib/execution/personal-visibility"
import {
  searchChatHistory,
  type ChatSearchDeps,
  type ChatSearchOutcome,
  type ChatSearchQuery,
  type ChatSearchResult,
} from "@/lib/chat/search/engine"

type ChatSearchRole = "user" | "assistant" | "system" | "other"
import { drainSearchIndex } from "@/lib/chat/search/indexer"
import { historyReferencesLiveOnHost } from "@/lib/chat/mentions/host-references"
import { transport as defaultTransport } from "@/lib/tauri/transport-instance"
import type { Transport } from "@/lib/tauri/transport-types"

export const SESSION_HISTORY_SEARCH_COMMAND = "session_history_search"
export const SESSION_HISTORY_SEARCH_QUERY_MAX_CHARS = 500
export const SESSION_HISTORY_SEARCH_MAX_RESULTS = 500
export const SESSION_HISTORY_SEARCH_ID_MAX_CHARS = 1_000

const VALID_ARCHIVED_FILTERS = new Set(["active", "archived", "all"])
const VALID_ROLES = new Set<ChatSearchRole>(["user", "assistant", "system", "other"])

export interface HostChatHistorySearchRequest {
  query: string
  maxResults?: number
  projectId?: string
  includeArchived?: boolean
  archivedFilter?: "active" | "archived" | "all"
  collapseBySession?: boolean
  roles?: ChatSearchRole[]
  createdAfter?: number
  createdBefore?: number
  includeScopedAsides?: boolean
  includeUnscoped?: boolean
}

export interface HostChatHistorySearchResponse {
  results: ChatSearchResult[]
  moreOlderHistory: boolean
  indexIncomplete: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function invalid(detail: string): Error {
  return new Error(`${SESSION_HISTORY_SEARCH_COMMAND}: ${detail}`)
}

export function parseHostChatHistorySearchRequest(payload: unknown): {
  request: HostChatHistorySearchRequest
  pairedReader?: unknown
} {
  if (!isRecord(payload)) throw invalid("payload must be an object")
  if (
    typeof payload.query !== "string" ||
    payload.query.trim().length === 0 ||
    payload.query.length > SESSION_HISTORY_SEARCH_QUERY_MAX_CHARS
  ) {
    throw invalid(
      `query must be a non-empty string of at most ${SESSION_HISTORY_SEARCH_QUERY_MAX_CHARS} chars`
    )
  }

  let maxResults: number | undefined
  if (payload.maxResults !== undefined) {
    if (
      typeof payload.maxResults !== "number" ||
      !Number.isInteger(payload.maxResults) ||
      payload.maxResults < 1 ||
      payload.maxResults > SESSION_HISTORY_SEARCH_MAX_RESULTS
    ) {
      throw invalid(
        `maxResults must be an integer between 1 and ${SESSION_HISTORY_SEARCH_MAX_RESULTS}`
      )
    }
    maxResults = payload.maxResults
  }

  let projectId: string | undefined
  if (payload.projectId !== undefined && payload.projectId !== null) {
    if (
      typeof payload.projectId !== "string" ||
      payload.projectId.length > SESSION_HISTORY_SEARCH_ID_MAX_CHARS
    ) {
      throw invalid("projectId must be a string")
    }
    if (payload.projectId.length > 0) projectId = payload.projectId
  }

  let includeArchived: boolean | undefined
  if (payload.includeArchived !== undefined) {
    if (typeof payload.includeArchived !== "boolean") {
      throw invalid("includeArchived must be a boolean")
    }
    includeArchived = payload.includeArchived
  }

  let archivedFilter: "active" | "archived" | "all" | undefined
  if (payload.archivedFilter !== undefined) {
    if (
      typeof payload.archivedFilter !== "string" ||
      !VALID_ARCHIVED_FILTERS.has(payload.archivedFilter)
    ) {
      throw invalid("archivedFilter must be active, archived, or all")
    }
    archivedFilter = payload.archivedFilter as "active" | "archived" | "all"
  }

  let collapseBySession: boolean | undefined
  if (payload.collapseBySession !== undefined) {
    if (typeof payload.collapseBySession !== "boolean") {
      throw invalid("collapseBySession must be a boolean")
    }
    collapseBySession = payload.collapseBySession
  }

  let roles: ChatSearchRole[] | undefined
  if (payload.roles !== undefined) {
    if (
      !Array.isArray(payload.roles) ||
      payload.roles.length > 4 ||
      !payload.roles.every((r) => typeof r === "string" && VALID_ROLES.has(r as ChatSearchRole))
    ) {
      throw invalid("roles must be an array of valid role names")
    }
    if (payload.roles.length > 0) roles = payload.roles as ChatSearchRole[]
  }

  let createdAfter: number | undefined
  if (payload.createdAfter !== undefined) {
    if (
      typeof payload.createdAfter !== "number" ||
      !Number.isFinite(payload.createdAfter) ||
      payload.createdAfter < 0
    ) {
      throw invalid("createdAfter must be a non-negative number")
    }
    createdAfter = payload.createdAfter
  }

  let createdBefore: number | undefined
  if (payload.createdBefore !== undefined) {
    if (
      typeof payload.createdBefore !== "number" ||
      !Number.isFinite(payload.createdBefore) ||
      payload.createdBefore < 0
    ) {
      throw invalid("createdBefore must be a non-negative number")
    }
    createdBefore = payload.createdBefore
  }

  let includeScopedAsides: boolean | undefined
  if (payload.includeScopedAsides !== undefined) {
    if (typeof payload.includeScopedAsides !== "boolean") {
      throw invalid("includeScopedAsides must be a boolean")
    }
    includeScopedAsides = payload.includeScopedAsides
  }

  let includeUnscoped: boolean | undefined
  if (payload.includeUnscoped !== undefined) {
    if (typeof payload.includeUnscoped !== "boolean") {
      throw invalid("includeUnscoped must be a boolean")
    }
    includeUnscoped = payload.includeUnscoped
  }

  return {
    request: {
      query: payload.query,
      ...(maxResults !== undefined ? { maxResults } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(includeArchived !== undefined ? { includeArchived } : {}),
      ...(archivedFilter !== undefined ? { archivedFilter } : {}),
      ...(collapseBySession !== undefined ? { collapseBySession } : {}),
      ...(roles !== undefined ? { roles } : {}),
      ...(createdAfter !== undefined ? { createdAfter } : {}),
      ...(createdBefore !== undefined ? { createdBefore } : {}),
      ...(includeScopedAsides !== undefined ? { includeScopedAsides } : {}),
      ...(includeUnscoped !== undefined ? { includeUnscoped } : {}),
    },
    pairedReader: payload.pairedReader,
  }
}

/**
 * Host RPC handler for `session_history_search`.
 *
 * Flushes dirty sessions on the Host, searches the Host's full Dexie corpus,
 * and filters out any session or personal message that the calling paired
 * device is not allowed to read.
 */
export interface HandleHostChatHistorySearchOptions {
  /** Shared-session access check supplied by the Host companion bridge (avoids chat -> collab upward import). */
  assertSessionRead?: (session: ChatSession) => Promise<void>
}

export async function handleHostChatHistorySearch(
  payload: unknown,
  options: HandleHostChatHistorySearchOptions = {}
): Promise<HostChatHistorySearchResponse> {
  const { request, pairedReader } = parseHostChatHistorySearchRequest(payload)
  await drainSearchIndex(undefined, { backfill: false }).catch(() => undefined)
  const outcome = await searchChatHistory({
    query: request.query,
    limit: request.maxResults,
    projectId: request.projectId,
    includeArchived: request.includeArchived,
    archivedFilter: request.archivedFilter,
    collapseBySession: request.collapseBySession,
    roles: request.roles,
    after: request.createdAfter,
    before: request.createdBefore,
    includeScopedAsides: request.includeScopedAsides,
    includeUnscoped: request.includeUnscoped,
  })

  if (outcome.results.length === 0) {
    return outcome
  }

  const db = getDb()
  const sessionIds = [...new Set(outcome.results.map((r) => r.sessionId))]
  const sessions = await db.sessions.bulkGet(sessionIds)
  const allowedSessionIds = new Set<string>()
  for (const session of sessions) {
    if (!session) continue
    if (!isSessionExposed(session, "external-connector")) continue
    if (options.assertSessionRead) {
      try {
        await options.assertSessionRead(session)
        allowedSessionIds.add(session.id)
      } catch {
        // Unauthorized shared session stays invisible.
      }
    } else {
      allowedSessionIds.add(session.id)
    }
  }

  const sessionFiltered = outcome.results.filter((r) => allowedSessionIds.has(r.sessionId))
  if (sessionFiltered.length === 0) {
    return {
      results: [],
      moreOlderHistory: outcome.moreOlderHistory,
      indexIncomplete: outcome.indexIncomplete,
    }
  }

  const messageIds = sessionFiltered.map((r) => r.messageId)
  const storedMessages = (await db.messages.bulkGet(messageIds)).filter(
    (row): row is NonNullable<typeof row> => row !== undefined
  )
  const { withheldMessageIds } = await preparePairedHistory(storedMessages, pairedReader)
  const withheldSet = new Set(withheldMessageIds)
  // A hit whose message is gone has nothing to open, and nothing to decide its
  // visibility by.
  const storedSet = new Set(storedMessages.map((message) => message.id))

  const results = sessionFiltered.filter(
    (r) => storedSet.has(r.messageId) && !withheldSet.has(r.messageId)
  )
  return {
    results,
    moreOlderHistory: outcome.moreOlderHistory,
    indexIncomplete: outcome.indexIncomplete,
  }
}

function isHostSearchResponse(value: unknown): value is HostChatHistorySearchResponse {
  if (!isRecord(value)) return false
  return (
    Array.isArray(value.results) &&
    typeof value.moreOlderHistory === "boolean" &&
    typeof value.indexIncomplete === "boolean"
  )
}

function mergeOutcomes(
  local: ChatSearchOutcome,
  remote: ChatSearchOutcome,
  query: ChatSearchQuery
): ChatSearchOutcome {
  const byMessageId = new Map<string, ChatSearchResult>()
  for (const hit of [...remote.results, ...local.results]) {
    const existing = byMessageId.get(hit.messageId)
    if (!existing || hit.score > existing.score) {
      byMessageId.set(hit.messageId, hit)
    }
  }

  let merged = [...byMessageId.values()]
  if (query.collapseBySession) {
    const bySession = new Map<string, { best: ChatSearchResult; totalCount: number }>()
    for (const hit of merged) {
      const hitCount = hit.count ?? 1
      const entry = bySession.get(hit.sessionId)
      if (!entry) {
        bySession.set(hit.sessionId, { best: hit, totalCount: hitCount })
      } else {
        const nextCount = Math.max(entry.totalCount, hitCount)
        if (
          hit.score > entry.best.score ||
          (hit.score === entry.best.score && hit.createdAt > entry.best.createdAt)
        ) {
          entry.best = hit
        }
        entry.totalCount = nextCount
      }
    }
    merged = [...bySession.values()].map(({ best, totalCount }) => ({
      ...best,
      count: totalCount,
    }))
  }

  merged.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt)
  const limit = Math.max(1, query.limit ?? 50)
  return {
    results: merged.slice(0, limit),
    moreOlderHistory: remote.moreOlderHistory || local.moreOlderHistory,
    indexIncomplete: remote.indexIncomplete || local.indexIncomplete,
  }
}

export interface SearchChatHistoryWithHostOptions {
  pendingRows?: () => readonly ChatSearchTextRow[]
  overrides?: Partial<ChatSearchDeps>
  onLocal?: (outcome: ChatSearchOutcome) => void
  transport?: Transport
  /** Override host-profile check (used in tests). */
  useHost?: boolean
}

/**
 * Search chat history locally, and when paired to a Host, also query the Host's
 * full history corpus via `session_history_search` so messages older than the
 * initial 500-row sync tail are still discoverable.
 */
export async function searchChatHistoryWithHost(
  query: ChatSearchQuery,
  options: SearchChatHistoryWithHostOptions = {}
): Promise<ChatSearchOutcome> {
  const signal = options.overrides?.signal
  signal?.throwIfAborted()
  const localPromise = searchChatHistory(query, {
    ...options.overrides,
    ...(options.pendingRows ? { pendingRows: options.pendingRows } : {}),
  })

  const shouldAskHost = options.useHost ?? historyReferencesLiveOnHost()
  if (!shouldAskHost) return localPromise

  const trimmed = query.query.trim()
  if (!trimmed) return localPromise

  const wirePayload: HostChatHistorySearchRequest = {
    query: trimmed.slice(0, SESSION_HISTORY_SEARCH_QUERY_MAX_CHARS),
    ...(query.limit !== undefined
      ? {
          maxResults: Math.min(
            Math.max(1, Math.floor(query.limit)),
            SESSION_HISTORY_SEARCH_MAX_RESULTS
          ),
        }
      : {}),
    ...(query.projectId ? { projectId: query.projectId } : {}),
    ...(query.includeArchived !== undefined ? { includeArchived: query.includeArchived } : {}),
    ...(query.archivedFilter !== undefined ? { archivedFilter: query.archivedFilter } : {}),
    ...(query.collapseBySession !== undefined
      ? { collapseBySession: query.collapseBySession }
      : {}),
    ...(query.roles && query.roles.length > 0
      ? {
          roles: query.roles.filter((r): r is ChatSearchRole =>
            VALID_ROLES.has(r as ChatSearchRole)
          ),
        }
      : {}),
    ...(query.after !== undefined ? { createdAfter: query.after } : {}),
    ...(query.before !== undefined ? { createdBefore: query.before } : {}),
    ...(query.includeScopedAsides !== undefined
      ? { includeScopedAsides: query.includeScopedAsides }
      : {}),
    ...(query.includeUnscoped !== undefined ? { includeUnscoped: query.includeUnscoped } : {}),
  }

  const clientTransport = options.transport ?? defaultTransport
  const [localOutcome, remoteOutcome] = await Promise.all([
    localPromise.then((local) => {
      signal?.throwIfAborted()
      options.onLocal?.(local)
      return local
    }),
    clientTransport
      .call<unknown>(
        SESSION_HISTORY_SEARCH_COMMAND,
        wirePayload as unknown as Record<string, unknown>,
        ...(signal ? [{ signal }] : [])
      )
      .then((res) => (isHostSearchResponse(res) ? res : null))
      .catch(() => null),
  ])

  signal?.throwIfAborted()
  if (!remoteOutcome) return localOutcome
  return mergeOutcomes(localOutcome, remoteOutcome, query)
}
