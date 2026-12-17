"use client"

/**
 * Two-way sync between the Traces channel's *view* controls (time range +
 * variable filters) and the page URL, so a link is shareable and reproduces
 * what the sender saw.
 *
 * - **URL → store.** Query params (`?trange=…&tf=…`, plus legacy `range` /
 *   `from` / `to` / `f` on a `channel=traces` link) take priority over
 *   persisted state. Runs on mount and whenever owned params change underneath
 *   the active channel so in-app deep links (`router.push`, notifications,
 *   back/forward) always hydrate even while Traces is already mounted.
 * - **store → URL.** Every control change — including the initial persisted
 *   view on open — is mirrored via `history.replaceState` (no navigation, no
 *   history spam) so the address bar always matches the window on screen and
 *   copying the URL reproduces it accurately.
 *
 * Loop-safety: both directions compare a fingerprint of ONLY the owned params
 * (`ownedParamsSignature`) against the one this hook last wrote or applied. Our
 * own `replaceState` shows up in `useSearchParams` as a change, but its
 * fingerprint is the one we just recorded, so it is a no-op; a write by the
 * shell (`channel`, `traceId`, `tview`) or the Logs panel leaves our
 * fingerprint untouched and is a no-op too. Only a genuinely different set of
 * Traces params re-hydrates.
 *
 * The store → URL effect reads `getState()` instead of its render-time closure.
 * On mount the hydrate effect runs first in the same commit and writes the
 * store synchronously; a closure-based write right after it would have pushed
 * the stale, pre-hydration values back over the link.
 *
 * Only the owned keys are rewritten; everything else in the query survives untouched. Client-only and
 * static-export safe: pure `window.history`/`location`, no RSC navigation.
 */

import { useEffect, useRef } from "react"
import { useSearchParams } from "next/navigation"
import {
  OBSERVABILITY_URL_PARAMS,
  useObservabilityStore,
} from "@/stores/observability/observability-store"
import {
  TRACE_CONTROL_PARAMS,
  decodeControls,
  encodeControls,
  ownedParamsSignature,
  replaceOwnedParams,
  type UrlControls,
} from "@/lib/observability/url-state"

/**
 * Every query param the Traces channel owns (view controls + Explore state).
 *
 * Defined on the store (and re-exported here) because this hook is only mounted
 * while the Traces channel is on screen, yet the channel's "Reset" lives in the
 * page header and is reachable from every channel. `resetView` clears them
 * itself — otherwise the store resets, nothing rewrites the query, and the next
 * visit to Traces re-hydrates the range and filters straight back out of the URL.
 */
export { OBSERVABILITY_URL_PARAMS }

function currentControls(): UrlControls {
  const s = useObservabilityStore.getState()
  return {
    rangePreset: s.rangePreset,
    customSince: s.customSince,
    customUntil: s.customUntil,
    filters: s.filters,
  }
}

function applyControls(decoded: UrlControls): void {
  const s = useObservabilityStore.getState()
  if (decoded.rangePreset === "custom") {
    if (decoded.customSince !== null && decoded.customUntil !== null) {
      s.setCustomRange(decoded.customSince, decoded.customUntil)
    }
  } else {
    s.setRangePreset(decoded.rangePreset)
  }
  s.setFilters(decoded.filters)
}

export function useObservabilityUrlSync(): void {
  // Subscribed so the store → URL effect re-runs on every control change; the
  // values themselves are re-read from `getState()` inside it (see header).
  const rangePreset = useObservabilityStore((s) => s.rangePreset)
  const customSince = useObservabilityStore((s) => s.customSince)
  const customUntil = useObservabilityStore((s) => s.customUntil)
  const filters = useObservabilityStore((s) => s.filters)

  // `null` outside an App Router tree (unit tests, Storybook); the effect
  // below falls back to `window.location`, which is the source of truth anyway.
  const searchParams = useSearchParams()
  const navigationKey = searchParams?.toString() ?? null

  /** Fingerprint of the owned params as this hook last wrote or applied them. */
  const lastSignature = useRef<string | null>(null)

  const writeUrl = useRef(() => {
    if (typeof window === "undefined") return
    const next = replaceOwnedParams(
      window.location.search,
      TRACE_CONTROL_PARAMS,
      encodeControls(currentControls())
    )
    const signature = ownedParamsSignature(next, TRACE_CONTROL_PARAMS)
    lastSignature.current = signature
    const current = window.location.search.replace(/^\?/, "")
    if (next === current) return
    const url = next ? `${window.location.pathname}?${next}` : window.location.pathname
    window.history.replaceState(window.history.state, "", url)
  })

  // URL → store, on mount and on any navigation that changed OUR params.
  useEffect(() => {
    if (typeof window === "undefined") return
    const search = window.location.search
    const signature = ownedParamsSignature(search, TRACE_CONTROL_PARAMS)
    if (signature === lastSignature.current) return
    const decoded = decodeControls(search)
    if (decoded) applyControls(decoded)
    // Re-write canonically either way: a navigation that DROPPED our params
    // gets the view on screen written back rather than leaving the address bar
    // describing nothing.
    writeUrl.current()
  }, [navigationKey])

  // store → URL on every control change.
  useEffect(() => {
    if (lastSignature.current === null) return // the hydrate effect owns the first write
    writeUrl.current()
  }, [rangePreset, customSince, customUntil, filters])
}
