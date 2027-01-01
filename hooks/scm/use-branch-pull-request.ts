"use client"

/**
 * The checked-out branch's pull request, kept up to date while it is looked
 * at: read again on a timer, when the branch or its commit changes here, and
 * after everything done to it.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useVisibilityAwareInterval } from "@/hooks/ui/use-visibility-aware-interval"
import {
  createBranchPullRequestSession,
  type BranchPullRequestSession,
  type BranchPullRequestView,
  type PullRequestWrite,
} from "@/lib/scm/branch-pull-request"
import type { OpenBranchPullRequestResult } from "@/lib/scm/pull-request"
import { gitErrorDetail } from "@/lib/git/load"

export const PULL_REQUEST_POLL_MS = 60_000
/** While checks run or the merge queue works, there is something to wait for. */
export const PULL_REQUEST_ACTIVE_POLL_MS = 20_000

interface Snapshot {
  session: BranchPullRequestSession
  branch: string | null
  view: BranchPullRequestView
}

export interface BranchPullRequestState {
  /** `null` until it was read. */
  view: BranchPullRequestView | null
  /** Why the last read failed. `view` is from before then. */
  error: string | null
  loading: boolean
  /** What is being written, by the key it was started with. */
  writing: string | null
  refresh: () => Promise<void>
  /** Resolves to why it failed, or `null`. Never rejects. */
  write: (key: string, write: PullRequestWrite) => Promise<string | null>
  open: (
    input: Parameters<BranchPullRequestSession["open"]>[0]
  ) => Promise<OpenBranchPullRequestResult>
  searchReviewers: (query: string) => Promise<string[]>
}

const WAITING = new Set(["waiting", "checking", "mergeable", "locked"])

/** Only what can change on GitHub is asked for again; the rest changes here. */
function pollInterval(view: BranchPullRequestView | null): number | null {
  if (view?.kind === "none") return PULL_REQUEST_POLL_MS
  if (view?.kind !== "found") return null
  if (view.pullRequest.state !== "open") return PULL_REQUEST_POLL_MS
  const { checks, queue } = view.pullRequest
  const moving =
    checks?.some((check) => check.state === "running") ||
    (queue?.entry && WAITING.has(queue.entry.state))
  return moving ? PULL_REQUEST_ACTIVE_POLL_MS : PULL_REQUEST_POLL_MS
}

export function useBranchPullRequest(
  {
    rootDir,
    branch,
    headOid,
  }: {
    rootDir: string
    branch: string | null
    /** The commit checked out here; a new one is a reason to look again. */
    headOid: string | null
  },
  createSession: typeof createBranchPullRequestSession = createBranchPullRequestSession
): BranchPullRequestState {
  const session = useMemo(() => createSession(rootDir), [createSession, rootDir])
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [failure, setFailure] = useState<{ session: object; message: string } | null>(null)
  const [loading, setLoading] = useState(false)
  const [writing, setWriting] = useState<string | null>(null)
  const latest = useRef(0)

  const refresh = useCallback(async () => {
    const order = ++latest.current
    setLoading(true)
    try {
      const view = await session.read(branch)
      if (order !== latest.current) return
      setSnapshot({ session, branch, view })
      setFailure(null)
    } catch (error) {
      if (order !== latest.current) return
      setFailure({ session, message: gitErrorDetail(error) })
    } finally {
      if (order === latest.current) setLoading(false)
    }
  }, [branch, session])

  useEffect(() => {
    // A checkout changes the branch and the commit one after the other.
    const id = window.setTimeout(() => void refresh(), 0)
    return () => {
      window.clearTimeout(id)
      // An answer that arrives after this is about something else.
      latest.current += 1
    }
  }, [refresh, headOid])

  // Another branch's pull request must not stand in for this one's.
  const view = snapshot?.session === session && snapshot.branch === branch ? snapshot.view : null
  useVisibilityAwareInterval(refresh, pollInterval(view), { fireOnVisible: true })

  const write = useCallback(
    async (key: string, change: PullRequestWrite) => {
      if (view?.kind !== "found") return null
      setWriting(key)
      let failed: string | null = null
      try {
        await session.write(view.pullRequest, change)
      } catch (error) {
        failed = gitErrorDetail(error)
      }
      // Read in both cases: an answer that got lost may have been a success.
      await refresh()
      setWriting((current) => (current === key ? null : current))
      return failed
    },
    [refresh, session, view]
  )

  const open = useCallback(
    async (input: Parameters<BranchPullRequestSession["open"]>[0]) => {
      try {
        return await session.open(input)
      } finally {
        await refresh()
      }
    },
    [refresh, session]
  )

  const searchReviewers = useCallback(
    async (query: string) =>
      view?.kind === "found" ? session.searchReviewers(view.pullRequest, query) : [],
    [session, view]
  )

  return {
    view,
    error: failure?.session === session ? failure.message : null,
    loading,
    writing,
    refresh,
    write,
    open,
    searchReviewers,
  }
}
