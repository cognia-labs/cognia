"use client"

/**
 * The foreground poller of account sync (ADR-0215 phase 2): every 20 s while
 * the flag is on, the page is visible and the profile is signed in to the
 * official account, look at the space and announce devices waiting for an
 * approval. A hidden page stops polling; becoming visible looks at once.
 * Failures back off to five minutes. An action asks for a look through the
 * store's `requestRefresh`.
 *
 * Off means off: with `enabled` false the hook schedules nothing and never
 * resolves a session or touches the network (`use-account-sync-poller.test.ts`).
 */

import { useEffect, useRef } from "react"

import {
  clearRequestNotification,
  notifyIncomingRequest,
  type RequestNotificationText,
} from "@/lib/account-sync/approval-notifications"
import type { LockManagerLike } from "@/lib/account-sync/data/engine"
import type { IncomingRequest } from "@/lib/account-sync/enrollment/approve"
import {
  createAccountSyncContext,
  type AccountSyncContext,
} from "@/lib/account-sync/enrollment/context"
import { pollAccountSync, pollDelayMs, requestChanges } from "@/lib/account-sync/poll"
import { officialSyncSession } from "@/lib/account-sync/sync-session"
import { useAccountSyncStore } from "@/stores/account-sync/account-sync-store"

export const ACCOUNT_SYNC_POLLER_LOCK = "cognia-account-sync:enrollment-poller"
/** Reduced fallback cadence when the data engine already holds a live WebSocket. */
export const ACCOUNT_SYNC_SOCKET_POLL_MS = 5 * 60_000

export interface UseAccountSyncPollerOptions {
  enabled: boolean
  notificationText: (request: IncomingRequest) => RequestNotificationText
  /** Test seam; defaults to the profile's official sync session. */
  resolveContext?: () => Promise<AccountSyncContext | null>
  /** Test seam. */
  poll?: typeof pollAccountSync
  /** Web Locks leader election; defaults to `navigator.locks` when available. */
  locks?: LockManagerLike | null
}

function defaultPollerLocks(): LockManagerLike | null {
  if (typeof navigator === "undefined") return null
  const locks = (navigator as { locks?: LockManagerLike }).locks
  return locks && typeof locks.request === "function" ? locks : null
}

function isPollerOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

/** One context per profile, space and host, so the API keeps its server clock offset. */
function contextResolver(): () => Promise<AccountSyncContext | null> {
  let cached: { key: string; context: AccountSyncContext } | null = null
  return async () => {
    const session = await officialSyncSession()
    if (!session) {
      cached = null
      return null
    }
    const key = `${session.localAccountId}\u0000${session.spaceId}\u0000${session.syncUrl}`
    if (cached?.key !== key) cached = { key, context: createAccountSyncContext(session) }
    return cached.context
  }
}

export function useAccountSyncPoller(options: UseAccountSyncPollerOptions): void {
  const refreshNonce = useAccountSyncStore((state) => state.refreshNonce)
  const engineLive = useAccountSyncStore((state) =>
    state.engineStatus?.kind === "running" ? state.engineStatus.live : null
  )
  const lookNow = useRef<(() => void) | null>(null)
  const textRef = useRef(options.notificationText)
  useEffect(() => {
    textRef.current = options.notificationText
  })
  const { enabled, resolveContext, poll, locks } = options

  useEffect(() => {
    if (!enabled) return
    const resolve = resolveContext ?? contextResolver()
    const look = poll ?? pollAccountSync
    const lockManager = locks === undefined ? defaultPollerLocks() : locks
    const announced = new Set<string>()
    let election: AbortController | null = null
    let electionKey: string | null = null
    let pendingRefresh = false
    let cancelled = false
    let running = false
    let leading = lockManager === null
    let failures = 0
    let timer: ReturnType<typeof setTimeout> | null = null

    const nextDelayMs = (incomingCount: number): number => {
      if (failures > 0) return pollDelayMs(failures)
      const status = useAccountSyncStore.getState().engineStatus
      if (status?.kind === "running" && status.live === "socket" && incomingCount === 0) {
        return ACCOUNT_SYNC_SOCKET_POLL_MS
      }
      return pollDelayMs(0)
    }

    const schedule = (delay: number, force = false) => {
      if (cancelled || (!leading && !force)) return
      if (running) {
        pendingRefresh = true
        return
      }
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void run(force), delay)
    }

    const run = async (force = false) => {
      if (cancelled || running) return
      if (!leading && !force) return
      // A hidden page waits for `visibilitychange`; an offline page waits for `online`.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      if (isPollerOffline()) return
      running = true
      let incomingCount = 0
      try {
        const context = await resolve()
        if (cancelled || document.visibilityState === "hidden") return
        elect(context)
        const result = await look(context)
        if (cancelled) return
        incomingCount = result.incoming.length
        useAccountSyncStore.getState().applyPoll(result, context, Date.now())
        failures = 0
        // Each tab needs its own view. Only the elected leader notifies and repeats.
        if (!leading) return
        const { added, ended } = requestChanges(announced, result.incoming)
        for (const request of added) {
          announced.add(request.requestId)
          void notifyIncomingRequest(request, textRef.current(request)).catch(() => {})
        }
        for (const requestId of ended) {
          announced.delete(requestId)
          void clearRequestNotification(requestId).catch(() => {})
        }
      } catch (error) {
        if (!cancelled && !election && document.visibilityState !== "hidden") elect(null)
        failures += 1
        if (!cancelled)
          useAccountSyncStore
            .getState()
            .failPoll(error instanceof Error ? error.message : String(error))
      } finally {
        running = false
        if (pendingRefresh) {
          pendingRefresh = false
          schedule(0, true)
        } else if (leading && !isPollerOffline()) {
          schedule(nextDelayMs(incomingCount))
        }
      }
    }

    const releaseLock = () => {
      election?.abort()
      election = null
      leading = lockManager === null
    }
    const elect = (context: AccountSyncContext | null) => {
      if (!lockManager) return
      const session = context?.session
      const key = JSON.stringify([session?.localAccountId, session?.spaceId, session?.syncUrl])
      if (electionKey !== key) {
        releaseLock()
        electionKey = key
        announced.clear()
      }
      if (election) return
      election = new AbortController()
      const { signal } = election
      void lockManager
        .request(ACCOUNT_SYNC_POLLER_LOCK + ":" + key, { signal }, async () => {
          if (signal.aborted) return
          leading = true
          if (!running) schedule(0)
          await new Promise<void>((release) =>
            signal.addEventListener("abort", () => release(), { once: true })
          )
        })
        .catch(() => undefined)
    }
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (timer) clearTimeout(timer)
        releaseLock()
        return
      }

      // First paint and return-to-foreground reads must not wait for another tab.
      schedule(0, true)
    }
    const onOnline = () => {
      if (document.visibilityState !== "hidden") {
        failures = 0
        schedule(0, true)
      }
    }
    document.addEventListener("visibilitychange", onVisibility)
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("online", onOnline)
    }
    lookNow.current = () => schedule(0, true)
    onVisibility()

    return () => {
      cancelled = true
      releaseLock()
      if (timer) clearTimeout(timer)
      document.removeEventListener("visibilitychange", onVisibility)
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("online", onOnline)
      }
      lookNow.current = null
    }
  }, [enabled, resolveContext, poll, locks])

  useEffect(() => {
    if (refreshNonce > 0) lookNow.current?.()
  }, [refreshNonce])

  // Re-evaluate cadence immediately when the data engine drops from live WS
  // back to polling so the enrollment poller never stalls on the 5 min timer.
  const prevLiveRef = useRef<typeof engineLive>(engineLive)
  useEffect(() => {
    const prev = prevLiveRef.current
    prevLiveRef.current = engineLive
    if (prev === "socket" && engineLive !== "socket") {
      lookNow.current?.()
    }
  }, [engineLive])
}
