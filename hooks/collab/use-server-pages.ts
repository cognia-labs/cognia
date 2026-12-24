"use client"

/**
 * A list the collaboration server answers a page at a time and nothing mirrors.
 *
 * Like {@link useServerAnswer} it is asked again when the change feed says it
 * may have changed, or on demand. A re-read goes as deep as the list on screen
 * and replaces it in one step, so rows somebody loaded never vanish because
 * something else changed. "Load more" pressed while a re-read is on its way
 * makes that read go one page deeper: the two never race for the same rows.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import type { CollabAccessSignal } from "@/lib/collab/feed"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

import { useCollabAccessSignal } from "./use-collab-access-signal"

type ChangedEntity = Extract<CollabAccessSignal, { reason: "changed" }>["entity"]

export interface ServerPages<P> {
  /** Every page read so far, in order; `null` until the first answer. */
  pages: readonly P[] | null
  /** When the first page was read. */
  readAt: number | null
  /** What the last read from the top was refused with. `pages` is then from before it. */
  error: unknown
  /** What the last "load more" was refused with. */
  moreError: unknown
  hasMore: boolean
  loadingMore: boolean
  loadMore: () => void
  reload: () => void
}

export interface ServerPagesQuestion<P> {
  /** Tells two lists apart: another one starts from nothing. */
  question: string
  /** What makes the answer out of date. */
  changedBy: readonly ChangedEntity[]
  /** `cursor` is what `nextOf` said of the page before, absent for the first. */
  ask: (
    context: CurrentCollabContext,
    page: { cursor: string | undefined; signal: AbortSignal }
  ) => Promise<P>
  /** Where the page after `page` starts, or nothing after the last one. */
  nextOf: (page: P) => string | null | undefined
  /** Wait this long before asking, for a question typed letter by letter. */
  delayMs?: number
}

interface Shown<P> {
  key: string
  pages?: readonly P[]
  readAt?: number
  error?: unknown
  moreError?: unknown
  loadingMore?: boolean
}

/** `context` null asks nothing. */
export function useServerPages<P>(
  context: CurrentCollabContext | null,
  { question, changedBy, ask, nextOf, delayMs = 0 }: ServerPagesQuestion<P>
): ServerPages<P> {
  const key = context
    ? JSON.stringify([context.client.baseUrl, context.orgId, context.userId, question])
    : null
  const [shown, setShown] = useState<Shown<P> | null>(null)
  const [revision, setRevision] = useState(0)
  const reload = useCallback(() => setRevision((value) => value + 1), [])
  useCollabAccessSignal((signals) => {
    if (signals.some((signal) => signal.reason === "gap" || changedBy.includes(signal.entity))) {
      reload()
    }
  }, key !== null)

  const latest = useRef({ context, ask, nextOf })
  useEffect(() => {
    latest.current = { context, ask, nextOf }
  })
  /** How many pages the reader asked to see, of which question. */
  const wanted = useRef<{ key: string | null; pages: number }>({ key: null, pages: 1 })
  /** The read of the current question: `fromTop` until it has replaced the list. */
  const reading = useRef<{ controller: AbortController; fromTop: boolean } | null>(null)

  useEffect(() => {
    if (!key) return
    if (wanted.current.key !== key) wanted.current = { key, pages: 1 }
    const controller = new AbortController()
    const { signal } = controller
    const current = { controller, fromTop: true }
    reading.current = current
    const read = async () => {
      const { context, ask, nextOf } = latest.current
      if (!context) return
      try {
        const pages: P[] = []
        let cursor: string | undefined
        do {
          pages.push(await ask(context, { cursor, signal }))
          if (signal.aborted) return
          cursor = nextOf(pages.at(-1)!) ?? undefined
        } while (cursor !== undefined && pages.length < wanted.current.pages)
        wanted.current.pages = pages.length
        setShown({ key, pages, readAt: Date.now() })
      } catch (cause) {
        if (signal.aborted) return
        // What was read before stays: a failed re-read says nothing about it.
        setShown((previous) => {
          const kept = previous?.key === key ? previous : null
          wanted.current.pages = Math.max(1, kept?.pages?.length ?? 1)
          return { key, pages: kept?.pages, readAt: kept?.readAt, error: cause }
        })
      }
      current.fromTop = false
    }
    const timer = delayMs ? setTimeout(() => void read(), delayMs) : undefined
    if (!timer) void read()
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [key, revision, delayMs])

  const current = shown?.key === key ? shown : null
  const pages = current?.pages ?? null
  const last = pages?.at(-1)
  const cursor = last === undefined ? undefined : (nextOf(last) ?? undefined)

  const loadMore = useCallback(() => {
    const run = reading.current
    if (!key || !pages || cursor === undefined || !run) return
    if (wanted.current.pages > pages.length) return
    wanted.current.pages = pages.length + 1
    setShown((previous) =>
      previous?.key === key ? { ...previous, loadingMore: true, moreError: undefined } : previous
    )
    // The re-read on its way reads this page too, after the ones before it.
    if (run.fromTop) return
    const { signal } = run.controller
    const { context, ask } = latest.current
    if (!context) return
    ask(context, { cursor, signal }).then(
      (page) => {
        if (signal.aborted) return
        setShown((previous) =>
          previous?.key === key
            ? { ...previous, pages: [...pages, page], loadingMore: false }
            : previous
        )
      },
      (cause) => {
        if (signal.aborted) return
        wanted.current.pages = pages.length
        setShown((previous) =>
          previous?.key === key ? { ...previous, moreError: cause, loadingMore: false } : previous
        )
      }
    )
  }, [key, pages, cursor])

  return {
    pages,
    readAt: current?.readAt ?? null,
    error: current?.error ?? null,
    moreError: current?.moreError ?? null,
    hasMore: cursor !== undefined,
    loadingMore: current?.loadingMore ?? false,
    loadMore,
    reload,
  }
}
