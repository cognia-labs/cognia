"use client"

/**
 * The search of a team files place (ADR-0262): what the collaboration server
 * finds anywhere in the workspace, or in every workspace of the org, paged on
 * its own.
 *
 * - `position` is where the workspace's files stand, as its listings say.
 *   Another position reads the matches again, as many as were asked for, so one
 *   that was renamed, moved or deleted since shows as it is now.
 * - The matches stay on screen until the next answer and when that fails,
 *   unless the refusal says they are not this person's to see.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import type { TeamFilesClient } from "@/lib/team-files/client"
import { teamFilesDenied, teamFilesErrorCode } from "@/lib/team-files/files-entries"
import type { TeamFileSearchHit } from "@/types/team-files"

/** Matches a search returns at a time. */
export const TEAM_SEARCH_PAGE_LIMIT = 100
/** The most the server puts on one page of matches. */
const TEAM_SEARCH_MAX_PAGE_LIMIT = 200

export interface TeamSearchInput {
  client: TeamFilesClient | null
  workspaceId: string
  scope: "workspace" | "org"
  /** What to look for; empty while nothing is. */
  query: string
  /** Null while no listing has answered yet, which a search waits for. */
  position: string | null
  /** The workspace's change number at `position`. */
  seq?: number
  debounceMs?: number
}

export interface TeamSearch {
  /** Absent until the first answer. */
  hits?: readonly TeamFileSearchHit[]
  /** The workspace's change number before `hits` were read. */
  seq?: number
  hasMore: boolean
  loadingMore: boolean
  loadMore: () => Promise<void>
  /** The newest read failed: its `files.errors.*` code. */
  error?: string
  /** Read the matches again. */
  reload: () => void
}

interface Found {
  /** The client and search these answer. */
  client: TeamFilesClient
  for: string
  hits?: TeamFileSearchHit[]
  nextCursor?: string
  seq?: number
  error?: string
}

const hitKey = (hit: TeamFileSearchHit) =>
  `${hit.workspaceId}|${hit.kind}|${hit.entry?.id ?? hit.folder?.id ?? ""}`

/** `next` after `hits`, without what a move between two pages listed twice. */
function appendHits(
  hits: readonly TeamFileSearchHit[],
  next: readonly TeamFileSearchHit[]
): TeamFileSearchHit[] {
  const byKey = new Map(hits.map((hit) => [hitKey(hit), hit]))
  for (const hit of next) byKey.set(hitKey(hit), hit)
  return [...byKey.values()]
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

export function useTeamSearch({
  client,
  workspaceId,
  scope,
  query,
  position,
  seq,
  debounceMs = 150,
}: TeamSearchInput): TeamSearch {
  const key = query ? JSON.stringify([workspaceId, scope, query]) : null
  const [found, setFound] = useState<Found | null>(null)
  const [loadingMoreFor, setLoadingMoreFor] = useState<string | null>(null)
  const [reloads, setReloads] = useState(0)
  /** Aborted when the matches are read again, so no page of an old read lands. */
  const abortRef = useRef<AbortController | null>(null)
  const moreRef = useRef<{ controller: AbortController; promise: Promise<void> } | null>(null)
  /** How many matches were asked for, which is how many a later read brings. */
  const wantedRef = useRef({ for: "", count: 0 })

  const current = found !== null && found.client === client && found.for === key ? found : null

  const readPage = useCallback(
    (signal: AbortSignal, options: { limit: number; cursor?: string }) => {
      const input = { q: query, signal, ...options }
      return scope === "org"
        ? client!.searchOrg(input)
        : client!.searchWorkspace(workspaceId, input)
    },
    [client, scope, workspaceId, query]
  )

  useEffect(() => {
    if (!client || key === null || position === null) return
    const controller = new AbortController()
    const { signal } = controller
    abortRef.current = controller
    const wanted = wantedRef.current.for === key ? wantedRef.current.count : 0
    const readAgain = async () => {
      let hits: TeamFileSearchHit[] = []
      let cursor: string | undefined
      do {
        const page = await readPage(signal, {
          limit: Math.min(
            Math.max(wanted - hits.length, TEAM_SEARCH_PAGE_LIMIT),
            TEAM_SEARCH_MAX_PAGE_LIMIT
          ),
          ...(cursor ? { cursor } : {}),
        })
        hits = appendHits(hits, page.items)
        cursor = page.nextCursor
      } while (cursor && hits.length < wanted)
      return { hits, ...(cursor ? { nextCursor: cursor } : {}) }
    }
    const timer = setTimeout(() => {
      readAgain().then(
        (answer) => {
          if (signal.aborted) return
          setFound({ client, for: key, ...answer, ...(seq !== undefined ? { seq } : {}) })
        },
        (caught: unknown) => {
          if (signal.aborted || isAbortError(caught)) return
          const error = teamFilesErrorCode(caught)
          setFound((prev) =>
            prev?.client === client && prev.for === key && !teamFilesDenied(error)
              ? { ...prev, error }
              : { client, for: key, error }
          )
        }
      )
    }, debounceMs)
    return () => {
      clearTimeout(timer)
      controller.abort()
      if (abortRef.current === controller) abortRef.current = null
    }
    // `position` moves with `seq`, which is only noted down.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key, readPage, position, debounceMs, reloads])

  const hits = current?.hits
  const nextCursor = current?.nextCursor
  const loadMore = useCallback((): Promise<void> => {
    const controller = abortRef.current
    if (!controller || key === null || !hits || nextCursor === undefined) return Promise.resolve()
    if (moreRef.current?.controller === controller) return moreRef.current.promise
    wantedRef.current = { for: key, count: hits.length + TEAM_SEARCH_PAGE_LIMIT }
    setLoadingMoreFor(key)
    const promise = readPage(controller.signal, {
      limit: TEAM_SEARCH_PAGE_LIMIT,
      cursor: nextCursor,
    })
      .then(
        (page) => {
          if (controller.signal.aborted) return
          setFound((prev) => {
            if (prev?.for !== key || !prev.hits) return prev
            const { nextCursor: _read, error: _past, ...kept } = prev
            return {
              ...kept,
              hits: appendHits(prev.hits, page.items),
              ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
            }
          })
        },
        (caught: unknown) => {
          if (controller.signal.aborted || isAbortError(caught)) return
          setFound((prev) =>
            prev?.for === key ? { ...prev, error: teamFilesErrorCode(caught) } : prev
          )
        }
      )
      .finally(() => {
        if (moreRef.current?.promise === promise) moreRef.current = null
        setLoadingMoreFor((loading) => (loading === key ? null : loading))
      })
    moreRef.current = { controller, promise }
    return promise
  }, [key, readPage, hits, nextCursor])

  const reload = useCallback(() => setReloads((count) => count + 1), [])

  return {
    ...(hits ? { hits } : {}),
    ...(current?.seq !== undefined ? { seq: current.seq } : {}),
    hasMore: nextCursor !== undefined,
    loadingMore: loadingMoreFor !== null && loadingMoreFor === key,
    loadMore,
    ...(current?.error ? { error: current.error } : {}),
    reload,
  }
}
