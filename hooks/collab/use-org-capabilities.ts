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
  | { status: "error"; message: string }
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
  result: OrgCapabilitiesResult
  /** Set while the latest recheck failed transiently; cleared by the next success. */
  refreshError?: string
}

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<OrgCapabilitiesResult>>()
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
  return { status: "error", message: messageOf(cause) }
}

export function useOrgCapabilities(
  workspaceId: string | null | undefined,
  deps: UseOrgCapabilitiesDeps = {}
): OrgCapabilitiesView & { refresh: () => void } {
  const [view, setView] = useState<OrgCapabilitiesView>({ status: "loading" })
  const [scopeVersion, setScopeVersion] = useState(0)
  const [tick, setTick] = useState(0)
  const depsRef = useRef(deps)
  useEffect(() => {
    depsRef.current = deps
  })
  /** Bumped per load, so only the newest load may write the view. */
  const generation = useRef(0)
  const lastTick = useRef(0)

  const refresh = useCallback(() => setTick((value) => value + 1), [])

  useEffect(
    () =>
      subscribeCollabScopeChanged(() => {
        setView({ status: "loading" })
        setScopeVersion((value) => value + 1)
      }),
    []
  )

  useEffect(() => {
    const interval = depsRef.current.refreshIntervalMs ?? ORG_CAPABILITIES_REFRESH_MS
    const timer = setInterval(refresh, interval)
    const onFocus = () => refresh()
    window.addEventListener("focus", onFocus)
    return () => {
      clearInterval(timer)
      window.removeEventListener("focus", onFocus)
    }
  }, [refresh])

  useEffect(() => {
    const current = ++generation.current
    const forced = tick !== lastTick.current
    lastTick.current = tick
    const workspace = workspaceId ?? null
    const d = depsRef.current
    const now = d.now ?? Date.now

    const apply = (next: OrgCapabilitiesView) => {
      if (generation.current === current) setView(next)
    }

    void (async () => {
      let context: CurrentCollabContext | null
      try {
        context = await (d.resolveContext ?? resolveCurrentCollabContext)()
      } catch (cause) {
        apply(failureView(cause))
        return
      }
      if (!context) {
        apply({ status: "unavailable", reason: "not-configured" })
        return
      }
      const key = scopeKey(context, workspace)
      const cached = cache.get(key)
      if (cached) {
        // Show what is known at once; only skip the request while it is fresh
        // and the last recheck did not fail.
        apply(viewOf(cached))
        if (!forced && !cached.refreshError && now() - cached.at < ORG_CAPABILITIES_FRESH_MS) {
          return
        }
      }
      const myEpoch = cacheEpoch
      let pending = inflight.get(key)
      if (!pending) {
        const created = (d.fetch ?? fetchOrgCapabilities)(context.client, {
          orgId: context.orgId,
          workspaceId: workspace,
        })
        pending = created
        inflight.set(key, created)
        const cleanup = () => {
          if (inflight.get(key) === created) inflight.delete(key)
        }
        void created.then(cleanup, cleanup)
      }
      try {
        const result = await pending
        const entry: CacheEntry = { at: now(), result }
        if (myEpoch === cacheEpoch) cache.set(key, entry)
        apply(viewOf(entry))
      } catch (cause) {
        const current = myEpoch === cacheEpoch ? cache.get(key) : undefined
        if (isAuthoritativeRefusal(cause)) {
          // The server answered "no": whatever was cached is no longer true.
          if (current) cache.delete(key)
          apply(failureView(cause))
          return
        }
        if (!current) {
          apply(failureView(cause))
          return
        }
        // Transient: keep the last confirmed answer on screen, marked stale,
        // and try again on the next tick.
        const stale: CacheEntry = { ...current, refreshError: messageOf(cause) }
        cache.set(key, stale)
        apply(viewOf(stale))
      }
    })()

    // No abort on cleanup: the request may be shared with other subscribers.
    // A superseded load's answer still fills the cache and is dropped by `apply`.
  }, [workspaceId, scopeVersion, tick])

  return { ...view, refresh }
}
