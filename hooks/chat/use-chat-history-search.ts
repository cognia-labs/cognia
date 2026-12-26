"use client"

import { useEffect, useRef, useState } from "react"

import { type ChatSearchOutcome, type ChatSearchQuery } from "@/lib/chat/search/engine"
import { searchChatHistoryWithHost } from "@/lib/chat/search/host-history-search"
import { pendingSearchRows } from "@/lib/chat/search/pending-rows"
import {
  drainSearchIndex,
  onSearchIndexProgress,
  scheduleSearchIndexDrain,
} from "@/lib/chat/search/indexer"
import { CONTENT_SEARCH_MIN_QUERY } from "@/lib/chat/conversation-search-scope"
import { onActiveDatabaseChange } from "@/lib/db/schema"
import { viewReadiness } from "@/lib/perf/view-readiness"

const EMPTY_OUTCOME: ChatSearchOutcome = {
  results: [],
  moreOlderHistory: false,
  indexIncomplete: false,
}

export interface UseChatHistorySearchOptions extends Omit<ChatSearchQuery, "query"> {
  /** Do not run while a palette is closed or content search is disabled. */
  enabled?: boolean
  /** Avoid broad, noisy one-character history scans. */
  minQueryLength?: number
}

export interface UseChatHistorySearchResult extends ChatSearchOutcome {
  loading: boolean
  error: Error | null
}

/** No search is running. */
const IDLE: UseChatHistorySearchResult = { ...EMPTY_OUTCOME, loading: false, error: null }
/** A search has been asked for and nothing has answered it yet. */
const PENDING: UseChatHistorySearchResult = { ...EMPTY_OUTCOME, loading: true, error: null }

/**
 * Race-safe UI bridge to the shared indexed chat-history engine.
 *
 * Callers own input debouncing because the sidebar also feeds the same
 * debounced value to its title/grouping model. This hook owns index freshness,
 * stale-response suppression, and the streaming-message fallback.
 */
export function useChatHistorySearch(
  query: string,
  {
    enabled = true,
    minQueryLength = CONTENT_SEARCH_MIN_QUERY,
    limit,
    projectId,
    includeArchived,
    archivedFilter,
    collapseBySession,
    includeUnscoped,
  }: UseChatHistorySearchOptions = {}
): UseChatHistorySearchResult {
  const trimmed = query.trim()
  const active = enabled && trimmed.length >= minQueryLength
  const searchKey = active
    ? JSON.stringify([
        trimmed,
        limit,
        projectId,
        includeArchived,
        archivedFilter,
        collapseBySession,
        includeUnscoped,
      ])
    : null
  const readiness = useRef<ReturnType<typeof viewReadiness.begin> | null>(null)
  const completed = useRef<UseChatHistorySearchResult | null>(null)
  const [refreshNonce, setRefreshNonce] = useState(0)
  // Filed under the search it answers, so a render that already asks for
  // another one never reads it: until the effect below has run, the state still
  // holds the previous words' hits, and Enter on that frame opened one of them.
  const [answer, setAnswer] = useState<{
    key: string | null
    result: UseChatHistorySearchResult
  }>({ key: null, result: IDLE })
  const state = searchKey === null ? IDLE : answer.key === searchKey ? answer.result : PENDING

  // Begin the lazy backfill as soon as a search-capable surface mounts. Work is
  // split into idle batches by the indexer, so this never blocks first paint.
  useEffect(() => {
    scheduleSearchIndexDrain()
  }, [])

  // Re-run active queries when the active database switches or when background
  // backfill projects more rows / finishes so pre-backfill queries update automatically.
  useEffect(() => {
    const bump = () => setRefreshNonce((n) => n + 1)
    const unsubDb =
      typeof onActiveDatabaseChange === "function"
        ? onActiveDatabaseChange(() => {
            // Another account's rows: nothing found so far is an answer here.
            setAnswer({ key: null, result: IDLE })
            scheduleSearchIndexDrain()
            bump()
          })
        : undefined
    const unsubProgress =
      typeof onSearchIndexProgress === "function" ? onSearchIndexProgress(bump) : undefined
    return () => {
      unsubDb?.()
      unsubProgress?.()
    }
  }, [])

  // Refreshing coverage can replace an in-flight request but it never starts
  // another user interaction. Settle only after React commits the matching result.
  useEffect(() => {
    if (!searchKey) return
    const handle = viewReadiness.begin("search", "query")
    readiness.current = handle
    return () => {
      handle.settle("cancelled", { waitForFrame: false })
      readiness.current = null
      completed.current = null
    }
  }, [searchKey])

  useEffect(() => {
    if (state !== completed.current || !readiness.current) return
    readiness.current.settle(state.error ? "error" : state.results.length ? "ready" : "empty")
    readiness.current = null
  }, [state])

  useEffect(() => {
    if (!searchKey) {
      // Dropped, not kept for the same words typed again: the index moves on.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setAnswer((prev) => (prev.key === null ? prev : { key: null, result: IDLE }))
      return
    }

    // An in-place refresh of the same search (e.g. backfill progress) keeps its
    // rows on screen while it runs. Another query starts from nothing: its
    // offsets are computed for different text.
    setAnswer((prev) => ({
      key: searchKey,
      result:
        prev.key === searchKey && prev.result.results.length > 0
          ? { ...prev.result, loading: true, error: null }
          : PENDING,
    }))

    const controller = new AbortController()
    const { signal } = controller
    const finish = (result: UseChatHistorySearchResult) => {
      completed.current = result
      setAnswer({ key: searchKey, result })
    }
    // `{ backfill: false }` — the query only needs the DIRTY sessions flushed
    // (so a just-sent message is findable). A backfill step reads 500 whole
    // message rows with their `parts`, and paying that per keystroke is what
    // made typing here cost more than the search it serves. The idle scheduler
    // still advances coverage.
    void drainSearchIndex(undefined, { backfill: false })
      .catch(() => undefined)
      .then(() => {
        signal.throwIfAborted()
        return searchChatHistoryWithHost(
          {
            query: trimmed,
            limit,
            projectId,
            includeArchived,
            archivedFilter,
            collapseBySession,
            includeUnscoped,
          },
          {
            pendingRows: pendingSearchRows,
            overrides: { signal },
            onLocal: (outcome) => {
              if (!outcome.results.length) return
              setAnswer({ key: searchKey, result: { ...outcome, loading: true, error: null } })
            },
          }
        )
      })
      .then((outcome) => {
        signal.throwIfAborted()
        finish({ ...outcome, loading: false, error: null })
      })
      .catch((cause: unknown) => {
        if (signal.aborted) return
        const error = cause instanceof Error ? cause : new Error(String(cause))
        finish({ ...EMPTY_OUTCOME, loading: false, error })
      })
    return () => controller.abort()
  }, [
    trimmed,
    searchKey,
    limit,
    projectId,
    includeArchived,
    archivedFilter,
    collapseBySession,
    includeUnscoped,
    refreshNonce,
  ])

  return state
}
