"use client"

/**
 * Backing state for the composer's `@memory:` / `@issue:` / `@plan:` /
 * `@chat:` / `@artifact:` panel.
 *
 * Deliberately much thinner than `use-remote-doc-search.ts`: every source here
 * reads this app's own records, so there is no account to pick, no host to be
 * unsupported on, and no network error taxonomy. What is left is a debounced
 * call and the discipline of not letting a stale response overwrite a newer
 * one. The one network leg — history on a paired device, asked of its host —
 * reports back only whether it had to settle for the device's copy.
 *
 * The debounce is shorter than the document one (which crosses a network) but
 * non-zero all the same — the memory and issue sources read whole tables and
 * filter in memory, so a fast typist would otherwise re-scan on every keystroke.
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { loggers } from "@cognia/logging"
import { invalidateEntityMentionCaches } from "@/lib/chat/mentions/entity-cache"
import {
  getEntityMentionSourceByPrefix,
  searchEntityMentionCandidates,
  type EntityMentionCandidate,
  type EntityMentionContext,
  type EntityMentionCoverage,
  type EntityMentionRefinement,
  type EntityMentionRefinementKind,
  type EntityMentionSearchPage,
  type EntityMentionSource,
} from "@/lib/chat/mentions/entity-sources"
import { onSearchIndexProgress } from "@/lib/chat/search/indexer"
import {
  historyReferencesLiveOnHost,
  isHistoryReferenceKind,
} from "@/lib/chat/mentions/host-references"
import { trackEvent } from "@/lib/telemetry/events/track-event"

/** Debounce before a local table scan runs. */
export const ENTITY_SEARCH_DEBOUNCE_MS = 120

export interface EntityMentionSearchInput {
  /** Namespace prefix from the trigger (`"issue:"`), or null when inactive. */
  namespace: string | null
  /** Text typed after the prefix. */
  query: string
  /** Workspace + conversation the composer sits in. */
  context: EntityMentionContext
  /**
   * What the person narrowed the list to in the panel, and how many pages
   * they asked for. Only the kinds in {@link EntityMentionSearchState.refinements}
   * mean anything to the source.
   */
  refine?: EntityMentionRefinement
}

const NO_REFINEMENTS: readonly EntityMentionRefinementKind[] = []

export interface EntityMentionSearchState {
  source: EntityMentionSource | null
  items: readonly EntityMentionCandidate[]
  loading: boolean
  /** Message from a failed read; the panel shows it instead of "no matches". */
  error: string | null
  /** Where the listed candidates came from, when that is not the whole story. */
  reach: EntityMentionSearchPage["reach"] | null
  /**
   * How much of the history the listed candidates were drawn from, when not
   * all of it: still being indexed, or cut off by a read budget. Without it a
   * short or empty list reads as "there is nothing more".
   */
  coverage: EntityMentionCoverage | null
  /** Another page would list more: the panel offers "Show more". */
  more: boolean
  /**
   * The ways this source can narrow its list here — the controls the panel
   * shows. Empty for a source that offers none, and for history on a paired
   * device, whose host search takes none yet.
   */
  refinements: readonly EntityMentionRefinementKind[]
  /**
   * The listed candidates answer the query as it is NOW. False while a newer
   * query is debouncing or loading: the rows still on screen belong to the
   * previous one, and confirming one of them would reference a record the
   * person did not search for.
   */
  settled: boolean
}

export function useEntityMentionSearch({
  namespace,
  query,
  context,
  refine,
}: EntityMentionSearchInput): EntityMentionSearchState {
  const source = useMemo(
    () => (namespace ? (getEntityMentionSourceByPrefix(namespace) ?? null) : null),
    [namespace]
  )
  const [items, setItems] = useState<readonly EntityMentionCandidate[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reach, setReach] = useState<EntityMentionSearchState["reach"]>(null)
  const [coverage, setCoverage] = useState<EntityMentionCoverage | null>(null)
  const [more, setMore] = useState(false)
  const [refinements, setRefinements] = useState<{
    source: EntityMentionSource
    kinds: readonly EntityMentionRefinementKind[]
  } | null>(null)
  // Bumped when the index projects more history while the answer on screen
  // said it was still indexing, so the same query is asked again.
  const [refresh, setRefresh] = useState(0)
  // The input the current `items` were computed for.
  const [answeredKey, setAnsweredKey] = useState<string | null>(null)
  // Which source the last effect run was for, so opening the panel (or
  // switching namespace inside it) can drop the candidate caches exactly once.
  const lastSourceRef = useRef<EntityMentionSource | null>(null)

  // `context` is a fresh object every render, so the effect keys off its two
  // primitive fields instead — otherwise the search would re-run on every
  // keystroke of the SURROUNDING message, not just this token.
  const projectId = context.projectId ?? null
  const sessionId = context.sessionId ?? null
  // The refinement too, field by field: the panel builds a fresh object as
  // often as it renders.
  const sourceSessionId = refine?.sourceSessionId ?? null
  const speaker = refine?.speaker ?? null
  const period = refine?.period ?? null
  const pages = refine?.pages ?? 1
  const trimmed = query.trim()
  const key = source
    ? [
        source.entityKind,
        trimmed,
        projectId ?? "",
        sessionId ?? "",
        sourceSessionId ?? "",
        speaker ?? "",
        period ?? "",
        pages,
      ].join("\u0000")
    : null

  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (!source) {
      lastSourceRef.current = null
      setItems([])
      setLoading(false)
      setError(null)
      setReach(null)
      setCoverage(null)
      setMore(false)
      return
    }
    // The panel just opened on this source. Drop the cached candidate lists,
    // for the reason ⌘K drops its own on dialog open: within one picking
    // session a 15 s TTL is invisible, but a user who just created the record
    // they are about to reference must not have to wait it out.
    if (lastSourceRef.current !== source) {
      lastSourceRef.current = source
      invalidateEntityMentionCaches()
    }
    // Aborted when this query is replaced: the index walks and the host
    // request stop, rather than finishing an answer nobody will read.
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    // What was found, for telemetry: counts and enums only, never the query.
    const report = (
      startedAt: number,
      resultCount: number,
      coverage: EntityMentionCoverage | "complete" | "failed",
      deviceCopy: boolean
    ) =>
      void trackEvent("chat.reference.searched", {
        entityKind: source.entityKind,
        resultCount,
        coverage,
        reach: deviceCopy
          ? "device-copy"
          : isHistoryReferenceKind(source.entityKind) && historyReferencesLiveOnHost()
            ? "host"
            : "local",
        query: trimmed ? "typed" : "empty",
        durationMs: Math.round(performance.now() - startedAt),
      })
    const handle = window.setTimeout(() => {
      const startedAt = performance.now()
      void searchEntityMentionCandidates(source, trimmed, {
        projectId,
        sessionId,
        signal: controller.signal,
        refine: {
          ...(sourceSessionId ? { sourceSessionId } : {}),
          ...(speaker ? { speaker } : {}),
          ...(period ? { period } : {}),
          pages,
        },
      })
        .then((page) => {
          if (controller.signal.aborted) return
          setItems(page.candidates)
          setReach(page.reach ?? null)
          setCoverage(page.coverage ?? null)
          setMore(page.more === true)
          setAnsweredKey(key)
          setLoading(false)
          report(
            startedAt,
            page.candidates.length,
            page.coverage ?? "complete",
            page.reach === "device-copy"
          )
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return
          loggers.chat.warn("entity mention search failed", {
            entityKind: source.entityKind,
            err: err instanceof Error ? err.message : String(err),
          })
          setItems([])
          setReach(null)
          setCoverage(null)
          setMore(false)
          setAnsweredKey(key)
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
          report(startedAt, 0, "failed", false)
        })
    }, ENTITY_SEARCH_DEBOUNCE_MS)
    return () => {
      controller.abort()
      window.clearTimeout(handle)
    }
  }, [source, trimmed, key, projectId, sessionId, sourceSessionId, speaker, period, pages, refresh])
  /* eslint-enable react-hooks/set-state-in-effect */

  // Which controls the source offers, asked once per source the panel opens
  // on: a history source answers from where the history lives.
  useEffect(() => {
    if (!source?.refinements) return
    let current = true
    void source
      .refinements()
      .then((kinds) => {
        if (current) setRefinements({ source, kinds })
      })
      .catch(() => {
        if (current) setRefinements({ source, kinds: NO_REFINEMENTS })
      })
    return () => {
      current = false
    }
  }, [source])
  const offered = source && refinements?.source === source ? refinements.kinds : NO_REFINEMENTS

  // While the answer on screen was drawn from a half-built index, each step of
  // the backfill may add the record the person is looking for. Ask again then,
  // for the query still typed — a newer query re-runs on its own.
  const answeredIndexing = coverage === "indexing" && answeredKey === key
  useEffect(() => {
    if (!answeredIndexing) return
    return onSearchIndexProgress(() => setRefresh((n) => n + 1))
  }, [answeredIndexing])

  // Memoized for the same reason `use-remote-doc-search.ts` memoizes its own
  // return: `composer-popover.tsx` builds its candidate list in a `useMemo`
  // whose dependency array holds this object, so a fresh identity every render
  // rebuilt the whole list each frame and reset the keyboard highlight
  // mid-typing.
  const settled = source !== null && answeredKey === key
  return useMemo(
    () => ({
      source,
      items,
      loading,
      error,
      reach,
      coverage,
      more,
      refinements: offered,
      settled,
    }),
    [source, items, loading, error, reach, coverage, more, offered, settled]
  )
}
