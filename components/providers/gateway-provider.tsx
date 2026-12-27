"use client"

/**
 * Inbound LLM gateway runtime bridge (desktop only).
 *
 * Two jobs while mounted:
 *   1. Publish the routing + credential snapshot into the Rust gateway —
 *      once on mount and again (debounced) whenever the relevant settings
 *      change, plus a slow periodic refresh so a long-lived session keeps
 *      the gateway's view fresh. The gateway serves window-closed off the
 *      last-pushed snapshot.
 *   2. Forward `gateway://request-outcome` events into the shared provider
 *      telemetry sink so inbound traffic trains the same health / breaker /
 *      cost stores the chat plane reads.
 *
 * No-op outside Tauri (web / mobile have no HTTP listener).
 */

import { useCallback, useEffect, useRef } from "react"
import { useShallow } from "zustand/react/shallow"

import { isTauri, transport } from "@/lib/tauri"
import {
  gatewayDecisionResponse,
  gatewayGetConfig,
  gatewayGetStatus,
  gatewayPushSnapshot,
} from "@/lib/tauri/gateway"
import { subscribeGatewaySnapshotChanged } from "@/lib/gateway/snapshot-events"
import {
  buildEnrichedGatewaySnapshot,
  SNAPSHOT_SETTINGS,
  type SnapshotSettingsSlice,
} from "@/lib/gateway/snapshot-publisher"
import { subscribeProviderSignIns } from "@/lib/ai/provider-availability"
import { credentialState, GATEWAY_TURN } from "@/lib/ai/routing/provider-credential"
import { installGatewayTelemetrySubscription } from "@/lib/gateway/telemetry-subscription"
import { resolveGatewayDecision, type GatewayDecideRequest } from "@/lib/gateway/decide"
import { subscribeSubscriptionChanged } from "@/lib/subscription/core/subscription-events"
import { useAccountStore } from "@/stores/account/account-store"
import { subscribeProviderCatalog } from "@cognia/provider-core/providers/catalog-revision"
import { loggers } from "@cognia/logging"
import { useSettingsStore } from "@/stores/settings"
import { useRefusedSignInStore } from "@/stores/settings/refused-sign-in-store"
import {
  GATEWAY_DECIDE_EVENT,
  GATEWAY_SNAPSHOT_INVALIDATED_EVENT,
  type GatewayAccountScope,
} from "@/types/gateway"

/** Slow periodic re-push so a multi-hour session never serves a stale snapshot. */
const PERIODIC_PUSH_MS = 5 * 60 * 1000
/** Coalesce bursts of settings writes into one push. */
const DEBOUNCE_MS = 1500

/** A change here changes the snapshot, so it has to be published again. */
function routingSliceKey(settings: SnapshotSettingsSlice | null | undefined): string {
  return JSON.stringify(
    SNAPSHOT_SETTINGS.map((key) => {
      if (key !== "routerFusion") return settings?.[key] ?? null
      // The gateway gets the switches alone (ADR-0188 B2), and a tripped surface
      // writes to this row too.
      const row = settings?.routerFusion
      return row ? [row.enabled, row.surfaces] : null
    })
  )
}

export function GatewayProvider() {
  const routingSlice = useSettingsStore(
    useShallow((s): SnapshotSettingsSlice =>
      Object.fromEntries(SNAPSHOT_SETTINGS.map((key) => [key, s.settings?.[key]]))
    )
  )
  const unlockedAccountId = useAccountStore((s) => s.unlockedAccountId)
  const sliceKey = routingSliceKey(routingSlice)
  const publicationScope = useRef<(GatewayAccountScope & { accountRequired: boolean }) | null>(null)
  const acceptsEvent = useCallback((event: GatewayAccountScope) => {
    const scope = publicationScope.current
    if (!scope || scope.ownerAccountId !== useAccountStore.getState().unlockedAccountId)
      return false
    return (
      !scope.accountRequired ||
      (event.ownerAccountId === scope.ownerAccountId &&
        event.accountGeneration === scope.accountGeneration)
    )
  }, [])

  // Snapshot publishing.
  useEffect(() => {
    if (!isTauri() || !unlockedAccountId) return
    let cancelled = false
    let revision = 0

    const push = async () => {
      const requestRevision = ++revision
      const stale = () =>
        cancelled ||
        requestRevision !== revision ||
        useAccountStore.getState().unlockedAccountId !== unlockedAccountId
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (stale()) return
          // Capture host ownership BEFORE reading credentials. Never stamp a
          // completed projection with a newer account generation.
          const status = await gatewayGetStatus()
          if (stale() || (status.accountRequired && status.ownerAccountId !== unlockedAccountId))
            return
          const live = useSettingsStore.getState().settings
          if (!live) return
          const context = {
            ownerAccountId: unlockedAccountId,
            accountGeneration: status.accountGeneration,
          }
          publicationScope.current = {
            ...context,
            accountRequired: status.accountRequired ?? false,
          }
          const projectionKey = routingSliceKey(live)
          const { loadSnapshotProfileMeta } = await import("@/lib/gateway/snapshot-publisher")
          const profileMeta = await loadSnapshotProfileMeta()
          const config = await gatewayGetConfig()
          if (stale()) return
          const snapshot = await buildEnrichedGatewaySnapshot(live, Date.now(), profileMeta, {
            subscriptionRotationProviderIds: config.subscriptionRotationProviderIds ?? [],
          })
          if (stale()) return
          if (routingSliceKey(useSettingsStore.getState().settings) !== projectionKey) {
            void push()
            return
          }
          const result = await gatewayPushSnapshot(snapshot, context)
          if (!result || result.accepted) return
          // A retry rebuilds ALL inputs, including vault credentials, against
          // freshly captured ownership and profile metadata.
          if (attempt === 1)
            loggers.app.warn("Gateway snapshot was rejected", { reason: result.reason })
        }
      } catch {
        if (!stale()) loggers.app.warn("Gateway snapshot publication failed")
      }
    }

    // Prepublish even before the first access key is created, so starting the
    // listener does not wait for the periodic refresh to acquire upstreams.
    let debounce: ReturnType<typeof setTimeout> | undefined
    const pushSoon = () => {
      clearTimeout(debounce)
      debounce = setTimeout(() => void push(), DEBOUNCE_MS)
    }
    pushSoon()
    const interval = setInterval(() => void push(), PERIODIC_PUSH_MS)
    // Model lists, prices and sign-ins live outside the settings store.
    const unsubscribeCatalog = subscribeProviderCatalog(pushSoon)
    const unsubscribeSignIns = subscribeProviderSignIns(pushSoon)
    const unsubscribeRefusals = useRefusedSignInStore.subscribe(pushSoon)
    const unsubscribeSubscription = subscribeSubscriptionChanged(() => void push())
    const unsubscribeConfig = subscribeGatewaySnapshotChanged(() => void push())
    const unsubscribeInvalidation = transport.subscribe(
      GATEWAY_SNAPSHOT_INVALIDATED_EVENT,
      () => void push()
    )

    return () => {
      cancelled = true
      publicationScope.current = null
      clearTimeout(debounce)
      clearInterval(interval)
      unsubscribeCatalog()
      unsubscribeSignIns()
      unsubscribeRefusals()
      unsubscribeSubscription()
      unsubscribeConfig()
      unsubscribeInvalidation()
    }
  }, [sliceKey, unlockedAccountId])

  // Shared telemetry and durable request log sink; also installed headlessly.
  useEffect(() => {
    if (!isTauri()) return
    return installGatewayTelemetrySubscription(transport, { acceptsEvent })
  }, [acceptsEvent])

  // Live routing decisions: the gateway asks per-request; run the full engine
  // and reply. The Rust side caps the wait, so a slow/failed reply degrades to
  // the snapshot — we just answer best-effort.
  useEffect(() => {
    if (!isTauri()) return
    const unsubscribe = transport.subscribe<GatewayDecideRequest>(GATEWAY_DECIDE_EVENT, (req) => {
      if (!acceptsEvent(req)) return
      void (async () => {
        let entries: { providerId: string; modelId: string }[] = []
        try {
          const live = useSettingsStore.getState().settings
          if (live) {
            const { buildRoutingEngine, buildRoutingEngineDeps } =
              await import("@cognia/provider-routing/build-preview-engine")
            // The renderer's in-flight counter is written only by the chat
            // plane, so fold in the gateway's own per-provider tally (W1.2b) —
            // otherwise `least-busy` reads 0 for every provider and a
            // concurrent burst all lands on the same deployment.
            const base = buildRoutingEngineDeps(live)
            const engine = buildRoutingEngine(live, {
              overrides: {
                getCredential: (id) => credentialState(live, id, GATEWAY_TURN),
                getInFlight: (id) => (base.getInFlight?.(id) ?? 0) + (req.inFlight?.[id] ?? 0),
              },
            })
            entries = await resolveGatewayDecision(req, engine, live)
          }
        } catch {
          entries = [] // any failure → empty = gateway uses its snapshot
        }
        if (acceptsEvent(req)) await gatewayDecisionResponse(req.requestId, entries).catch(() => {})
      })()
    })
    return unsubscribe
  }, [acceptsEvent])

  return null
}

export default GatewayProvider
