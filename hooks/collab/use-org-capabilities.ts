"use client"

/**
 * The capabilities answer for the current org (and workspace), live.
 *
 * # Presentation only
 *
 * What this returns decides which controls are offered and which reason is
 * shown. Every write is still decided by the server on its own request; see
 * `lib/collab/capabilities.ts`.
 *
 * # Scope is the cache key, and a late answer is discarded
 *
 * The answer belongs to one endpoint, profile, org, person and workspace. An
 * org switch while a request is in flight must not paint the old org's answer
 * into the new org's view, so every result is applied only if the scope it was
 * asked for is still the current one, and the cache is keyed by the full scope.
 *
 * # A failed refresh is shown, not hidden
 *
 * A refresh that fails for a transient reason (offline, a 5xx) keeps the last
 * answer on screen, but marked: `confirmedAt` says when the server last said
 * so, and `refreshError` says that the recheck failed. Painting an hours-old
 * answer as plainly `ready` is how a revoked person keeps seeing controls they
 * no longer hold. A refusal that IS an answer (401 signed out, 403 not in the
 * org or the org suspended) drops the cached answer at once: keeping it would
 * be exactly the stale authorization this hook must not show.
 *
 * # In memory only
 *
 * Nothing is written to Dexie. A persisted copy would outlive a revocation on
 * an offline device and is exactly the "cached authorization" the plan rules
 * out. Components mounted together share one request through `inflight`.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import { CollabError } from "@/lib/collab/client"
import {
  fetchOrgCapabilities,
  type OrgCapabilities,
  type OrgCapabilitiesResult,
} from "@/lib/collab/capabilities"
import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"

/** Reuse an answer this young instead of asking again. */
export const ORG_CAPABILITIES_FRESH_MS = 30_000
/** Re-ask on this interval while something is mounted. */
export const ORG_CAPABILITIES_REFRESH_MS = 60_000

export type OrgCapabilitiesView =
  | { status: "loading" }
  | { status: "unavailable"; reason: "not-configured" | "not-signed-in" }
  | { status: "hidden" }
  /** `refused`: the server answered, and the answer is no standing here. */
  | { status: "error"; message: string; refused?: true }
  | {
      status: "ready"
      capabilities: OrgCapabilities
      /** When this client last heard this answer from the server. */
      confirmedAt: number
      /** The last recheck failed for a transient reason; the answer may be stale. */
      refreshError: string | null
    }

export interface UseOrgCapabilitiesDeps {
  resolveContext?: () => Promise<CurrentCollabContext | null>
  fetch?: typeof fetchOrgCapabilities
  now?: () => number
  refreshIntervalMs?: number
}

interface CacheEntry {
  /** When the server last confirmed `result`. */
  at: number
  /** When the request that `result` answers was sent. */
  askedAt: number
  result: OrgCapabilitiesResult
  /** Set while the latest recheck failed transiently; cleared by the next success. */
  refreshError?: string
}

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, { repeat: boolean }>()
const listeners = new Map<string, Set<(view: OrgCapabilitiesView) => void>>()

function publish(key: string, view: OrgCapabilitiesView) {
  listeners.get(key)?.forEach((listener) => listener(view))
}
let cacheEpoch = 0

/** Test seam: forget every cached answer. */
export function __resetOrgCapabilitiesCacheForTesting(): void {
  cacheEpoch += 1
  cache.clear()
  inflight.clear()
}

subscribeCollabScopeChanged(() => {
  cacheEpoch += 1
  cache.clear()
  inflight.clear()
})

function scopeKey(context: CurrentCollabContext, workspaceId: string | null): string {
  return [
    context.client.baseUrl,
    context.localAccountId,
    context.orgId,
    context.userId,
    workspaceId ?? "",
  ].join("|")
}

function viewOf(entry: CacheEntry): OrgCapabilitiesView {
  return entry.result.status === "ready"
    ? {
        status: "ready",
        capabilities: entry.result.capabilities,
        confirmedAt: entry.at,
        refreshError: entry.refreshError ?? null,
      }
    : { status: entry.result.status }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * A refusal the server meant: signed out (401), or no standing in this org at
 * all, including a suspended org (403). Unlike a dropped connection, it is the
 * answer, and a cached `ready` must not outlive it.
 */
function isAuthoritativeRefusal(cause: unknown): boolean {
  return cause instanceof CollabError && (cause.status === 401 || cause.status === 403)
}

function failureView(cause: unknown): OrgCapabilitiesView {
  if (cause instanceof CollabError && cause.status === 401) {
    return { status: "unavailable", reason: "not-signed-in" }
  }
  return {
    status: "error",
    message: messageOf(cause),
    ...(isAuthoritativeRefusal(cause) ? { refused: true as const } : {}),
  }
}

/**
 * Whether the server has said this person holds nothing here. A dropped
 * connection, a 5xx or a request still out has said nothing at all.
 */
export function isCapabilityRefusal(view: OrgCapabilitiesView): boolean {
  switch (view.status) {
    case "hidden":
      return true
    case "unavailable":
      return view.reason === "not-signed-in"
    case "error":
      return view.refused === true
    default:
      return false
  }
}

/**
 * Why a mounted reader asks again. A `write` made its own change, so an answer
 * asked for before it settled is worthless. A `recheck` (focus, the interval)
 * happens to every reader at once and any answer asked for since then will do.
 */
type AskAgain = { reason: "write" } | { reason: "recheck"; since: number }

export function useOrgCapabilities(
  workspaceId: string | null | undefined,
  deps: UseOrgCapabilitiesDeps = {}
): OrgCapabilitiesView & { refresh: () => void } {
  const workspace = workspaceId ?? null
  const [loaded, setLoaded] = useState<{
    workspace: string | null
    view: OrgCapabilitiesView
  } | null>(null)
  const view: OrgCapabilitiesView =
    loaded?.workspace === workspace ? loaded.view : { status: "loading" }
  const [scopeVersion, setScopeVersion] = useState(0)
  const [ask, setAsk] = useState<AskAgain | null>(null)
  const depsRef = useRef(deps)
  useEffect(() => {
    depsRef.current = deps
  })
  const lastAsk = useRef<AskAgain | null>(null)

  const refresh = useCallback(() => setAsk({ reason: "write" }), [])

  useEffect(
    () =>
      subscribeCollabScopeChanged(() => {
        setLoaded(null)
        setScopeVersion((value) => value + 1)
      }),
    []
  )

  useEffect(() => {
    const interval = depsRef.current.refreshIntervalMs ?? ORG_CAPABILITIES_REFRESH_MS
    const recheck = () => setAsk({ reason: "recheck", since: (depsRef.current.now ?? Date.now)() })
    const timer = setInterval(recheck, interval)
    const onFocus = () => recheck()
    window.addEventListener("focus", onFocus)
    return () => {
      clearInterval(timer)
      window.removeEventListener("focus", onFocus)
    }
  }, [])

  useEffect(() => {
    const epoch = cacheEpoch
    let disposed = false
    let unsubscribe: (() => void) | undefined
    const asked = ask !== lastAsk.current ? ask : null
    lastAsk.current = ask
    const d = depsRef.current
    const now = d.now ?? Date.now

    const apply = (next: OrgCapabilitiesView) => {
      if (!disposed && epoch === cacheEpoch) setLoaded({ workspace, view: next })
    }

    void (async () => {
      let context: CurrentCollabContext | null
      try {
        context = await (d.resolveContext ?? resolveCurrentCollabContext)()
      } catch (cause) {
        apply(failureView(cause))
        return
      }
      if (disposed || epoch !== cacheEpoch) return
      if (!context) {
        apply({ status: "unavailable", reason: "not-configured" })
        return
      }
      const key = scopeKey(context, workspace)
      const subscribers = listeners.get(key) ?? new Set()
      listeners.set(key, subscribers)
      subscribers.add(apply)
      unsubscribe = () => {
        subscribers.delete(apply)
        if (!subscribers.size) listeners.delete(key)
      }
      const cached = cache.get(key)
      if (cached) {
        // Show what is known at once; only skip the request while it is fresh
        // and the last recheck did not fail.
        apply(viewOf(cached))
        const goodEnough =
          asked === null
            ? now() - cached.at < ORG_CAPABILITIES_FRESH_MS
            : asked.reason === "recheck" && cached.askedAt >= asked.since
        if (goodEnough && !cached.refreshError) return
      }
      const current = inflight.get(key)
      if (current) {
        // A write can invalidate a request that started before it committed.
        // All readers share one trailing read and discard the earlier answer.
        if (asked?.reason === "write") current.repeat = true
        return
      }
      const request = { repeat: false }
      inflight.set(key, request)
      try {
        do {
          request.repeat = false
          const askedAt = now()
          try {
            const result = await (d.fetch ?? fetchOrgCapabilities)(context.client, {
              orgId: context.orgId,
              workspaceId: workspace,
            })
            if (epoch !== cacheEpoch) return
            if (request.repeat) continue
            const entry: CacheEntry = { at: now(), askedAt, result }
            cache.set(key, entry)
            publish(key, viewOf(entry))
          } catch (cause) {
            if (epoch !== cacheEpoch) return
            if (request.repeat) continue
            if (!cached || isAuthoritativeRefusal(cause)) {
              cache.delete(key)
              publish(key, failureView(cause))
            } else {
              const stale = { ...cached, refreshError: messageOf(cause) }
              cache.set(key, stale)
              publish(key, viewOf(stale))
            }
          }
        } while (request.repeat)
      } finally {
        if (epoch === cacheEpoch) inflight.delete(key)
      }
    })()

    // A request can outlive its first reader. Other readers still need its result.
    return () => {
      disposed = true
      unsubscribe?.()
    }
  }, [workspace, scopeVersion, ask])

  return { ...view, refresh }
}
