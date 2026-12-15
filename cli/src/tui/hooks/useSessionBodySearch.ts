/**
 * Run a message-text search over a list of sessions while it is switched on
 * (G02): a short pause after the last keystroke, then the sliced search,
 * reporting results as they arrive. A new query, a different list or turning
 * it off abandons the search in flight, so only the latest query reports.
 * The caller keeps the results (component state, or the reducer for
 * `/sessions`), so the list it shows and the rows it navigates agree.
 */
import { useEffect, useMemo, useRef } from "react"

import {
  bodyNeedleReady,
  bodySearchNeedle,
  type SessionBodySearcher,
} from "../runtime/session-body-index"
import type { SessionBodyResults } from "../state/types"

/** Pause after the last keystroke before a search starts. */
export const BODY_SEARCH_DEBOUNCE_MS = 150

export function useSessionBodySearch({
  search,
  query,
  sessionIds,
  enabled,
  onResults,
}: {
  search: SessionBodySearcher | undefined
  query: string
  /** The sessions the list shows, in its order. */
  sessionIds: readonly string[]
  enabled: boolean
  onResults: (results: SessionBodyResults) => void
}): void {
  const report = useRef(onResults)
  const ids = useRef(sessionIds)
  useEffect(() => {
    report.current = onResults
    ids.current = sessionIds
  })
  const needle = bodySearchNeedle(query)
  // The list is rebuilt on every refresh; search again only when it changes.
  const list = useMemo(() => sessionIds.join("\n"), [sessionIds])
  useEffect(() => {
    if (!enabled || !search) return
    if (!bodyNeedleReady(needle)) {
      report.current({ query: needle, matches: [], scanned: 0, total: 0, done: true })
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(() => {
      search(needle, ids.current, {
        signal,
        onProgress: (results) => {
          if (!signal.aborted) report.current(results)
        },
      }).then(
        (results) => {
          if (!signal.aborted) report.current(results)
        },
        () => {
          // Aborted: a newer query owns the list. Anything else ends this
          // search with nothing found rather than a list that never settles.
          if (!signal.aborted) {
            report.current({
              query: needle,
              matches: [],
              scanned: 0,
              total: ids.current.length,
              done: true,
            })
          }
        }
      )
    }, BODY_SEARCH_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [enabled, search, needle, list])
}
