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
      ])
    : null
  const lastQueryRef = useRef<string | null>(null)
  const readiness = useRef<ReturnType<typeof viewReadiness.begin> | null>(null)
  const completed = useRef<UseChatHistorySearchResult | null>(null)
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
            lastQueryRef.current = null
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
      lastQueryRef.current = null
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState({ ...EMPTY_OUTCOME, loading: false, error: null })
      return
    }

    // Clear old offsets immediately when the query changes: keeping prior
    // snippets while a new query is loading would highlight positions computed
    // for different text. Only preserve current rows across an in-place refresh
    // (e.g. backfill progress) for the same trimmed query.
    const sameQueryRefresh = lastQueryRef.current === searchKey
    lastQueryRef.current = searchKey
    setState((prev) => ({
      ...(sameQueryRefresh && prev.results.length > 0 ? prev : EMPTY_OUTCOME),
      loading: true,
      error: null,
    }))

    const controller = new AbortController()
    const { signal } = controller
    const finish = (result: UseChatHistorySearchResult) => {
      completed.current = result
      setState(result)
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
          },
          {
            pendingRows: pendingSearchRows,
            overrides: { signal },
            onLocal: (outcome) => {
              if (outcome.results.length) setState({ ...outcome, loading: true, error: null })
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
    refreshNonce,
  ])

  return state
}
