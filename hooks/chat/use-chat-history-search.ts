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
import { onChatSearchTextBackfilled } from "@/lib/db/chat-search-text"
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
  }: UseChatHistorySearchOptions = {}
): UseChatHistorySearchResult {
  const requestRef = useRef(0)
  const lastQueryRef = useRef("")
  const [refreshNonce, setRefreshNonce] = useState(0)
  const [state, setState] = useState<UseChatHistorySearchResult>({
    ...EMPTY_OUTCOME,
    loading: false,
    error: null,
  })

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
            scheduleSearchIndexDrain()
            bump()
          })
        : undefined
    const unsubBackfill =
      typeof onChatSearchTextBackfilled === "function"
        ? onChatSearchTextBackfilled((event) => {
            if (event.rows.length > 0 || event.complete) bump()
          })
        : undefined
    const unsubProgress =
      typeof onSearchIndexProgress === "function"
        ? onSearchIndexProgress((report) => {
            if (report.backfilled > 0 || report.backfillComplete) bump()
          })
        : undefined
    return () => {
      unsubDb?.()
      unsubBackfill?.()
      unsubProgress?.()
    }
  }, [])

  useEffect(() => {
    const trimmed = query.trim()
    const requestId = ++requestRef.current
    if (!enabled || trimmed.length < minQueryLength) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState({ ...EMPTY_OUTCOME, loading: false, error: null })
      return
    }

    // Clear old offsets immediately when the query changes: keeping prior
    // snippets while a new query is loading would highlight positions computed
    // for different text. Only preserve current rows across an in-place refresh
    // (e.g. backfill progress) for the same trimmed query.
    const sameQueryRefresh = lastQueryRef.current === trimmed
    lastQueryRef.current = trimmed
    setState((prev) => ({
      ...(sameQueryRefresh && prev.results.length > 0 ? prev : EMPTY_OUTCOME),
      loading: true,
      error: null,
    }))

    const readiness = viewReadiness.begin("search", "query")
    // `{ backfill: false }` — the query only needs the DIRTY sessions flushed
    // (so a just-sent message is findable). A backfill step reads 500 whole
    // message rows with their `parts`, and paying that per keystroke is what
    // made typing here cost more than the search it serves. The idle scheduler
    // still advances coverage.
    void drainSearchIndex(undefined, { backfill: false })
      .catch(() => undefined)
      .then(() =>
        searchChatHistoryWithHost(
          {
            query: trimmed,
            limit,
            projectId,
            includeArchived,
            archivedFilter,
            collapseBySession,
          },
          { pendingRows: pendingSearchRows }
        )
      )
      .then((outcome) => {
        if (requestRef.current !== requestId) {
          readiness.settle("cancelled", { waitForFrame: false })
          return
        }
        setState({ ...outcome, loading: false, error: null })
        readiness.settle(outcome.results.length > 0 ? "ready" : "empty")
      })
      .catch((cause: unknown) => {
        if (requestRef.current !== requestId) {
          readiness.settle("cancelled", { waitForFrame: false })
          return
        }
        const error = cause instanceof Error ? cause : new Error(String(cause))
        setState({ ...EMPTY_OUTCOME, loading: false, error })
        readiness.settle("error", { waitForFrame: false })
      })
  }, [
    query,
    enabled,
    minQueryLength,
    limit,
    projectId,
    includeArchived,
    archivedFilter,
    collapseBySession,
    refreshNonce,
  ])

  return state
}
