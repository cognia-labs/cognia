"use client"

// Generic UI slot renderer for the 27 implemented `CanonicalExtensionPoint`s
// declared in `lib/plugin/contracts/plugin-points.ts`. Host code drops one of
// these in the right region (chat.input.above, settings.plugins, etc.) and
// every plugin that registered a component for that point gets rendered in
// `priority` order. Each plugin is wrapped in its own ErrorBoundary so a
// throwing extension can't take down the host UI.
//
// Built-in feature modules fill the same points from their UI manifests
// (`slots`, ADR-0250 §14). Their contributions render first, in module id
// order, each behind its own boundary (`components/modules/slots.tsx`); a
// `limit` counts them too.

import { useEffect, useSyncExternalStore, type ReactNode } from "react"
import { PluginSurface } from "@/components/plugins/plugin-surface"
import { ModuleSlotContributions, moduleSlotEntries } from "@/components/modules/slots"
import { useSurfaceProjections } from "./use-surface-projections"
import {
  getExtensionRevision,
  hasRegisteredExtensionsForPoint,
  subscribeExtensionChanges,
} from "@/lib/plugin/api/extension-api"
import {
  getContextKeyRevision,
  subscribeContextKeys,
} from "@/lib/plugin/context-keys/context-key-store"
import {
  getExtensionPointFormFactor,
  type CanonicalExtensionPoint,
} from "@/lib/plugin/contracts/plugin-points"
import type { PluginSurfaceFormFactor } from "@/types/plugin/plugin-surface"
import {
  ensureBootCapability,
  isBootCapabilityRequested,
  subscribeBootCapabilities,
} from "@/lib/boot/capabilities"
import { usePluginStore } from "@/stores/plugin-runtime"

/** Hoisted so the slot wrapper's style prop keeps a stable identity. */
const INLINE_SIZE_CONTAINER = { containerType: "inline-size" } as const

const getRuntimeRequested = () => isBootCapabilityRequested("plugin-runtime")

/**
 * Deduplicate `onView:<point>` lazy activation dispatches per manager instance
 * and discovered plugin set, so mounting 50+ chat message rows with 4 slots
 * each dispatches `handleActivationEvent("onView:chat.message.*")` once rather
 * than 200+ times during scroll/virtualization. Automatically resets whenever
 * `resetPluginManager()` creates a new manager or when the installed plugin
 * count changes.
 */
const dispatchedViewPoints = new WeakMap<object, Map<string, number>>()

interface Props {
  point: CanonicalExtensionPoint
  /** Optional className applied to the wrapper around all rendered extensions. */
  className?: string
  /** Cap the number of extensions rendered (e.g., toolbar slots take 3 + overflow). */
  limit?: number
  /** Fallback rendered when no extensions are registered for the point. */
  fallback?: ReactNode
  /**
   * Optional host-provided context bag merged into each extension's props
   * as `context`. Inbox slots use this to deliver `conversationKey`,
   * `adapterId`, `platform`, `draftId`, etc. — so plugin contributions can
   * react to the active conversation without re-deriving identifiers from
   * the URL or store. The shape is freeform; each slot's docs should
   * describe the keys it provides.
   */
  context?: Readonly<Record<string, unknown>>
}

function PluginExtensionSlotActive({
  point,
  className,
  limit,
  fallback,
  context,
  shownModules,
}: Props & { shownModules: ReturnType<typeof moduleSlotEntries> }) {
  // Re-render when context keys flip so `when`-gated extensions appear/disappear live.
  useSyncExternalStore(subscribeContextKeys, getContextKeyRevision, () => 0)
  const ordered = useSurfaceProjections(point, context)
  const visible =
    typeof limit === "number" ? ordered.slice(0, Math.max(0, limit - shownModules.length)) : ordered

  if (visible.length === 0 && shownModules.length === 0) {
    return fallback ? <>{fallback}</> : null
  }

  const formFactor = getExtensionPointFormFactor(point)

  return (
    <div
      className={className}
      data-plugin-extension-slot={point}
      data-extension-count={shownModules.length + visible.length}
      data-form-factor={formFactor}
      // Makes this wrapper a query container, so a plugin's scoped stylesheet
      // can respond to how wide its slot actually is (`@container (min-width:
      // …)`) without the host measuring anything per frame. `inline-size` only
      // — a `size` container would need a fixed block size and would collapse
      // slots whose height is driven by their content.
      style={INLINE_SIZE_CONTAINER}
    >
      <ModuleSlotContributions entries={shownModules} formFactor={formFactor} context={context} />
      {visible.map((ext) => {
        const Cmp = ext.component as unknown as React.ComponentType<{
          pluginId: string
          extensionId: string
          formFactor: PluginSurfaceFormFactor
          context?: Readonly<Record<string, unknown>>
        }>
        return (
          <PluginSurface
            key={ext.id}
            pluginId={ext.pluginId}
            surfaceId={ext.id}
            formFactor={formFactor}
            minWidth={ext.options.minWidth}
            maxWidth={ext.options.maxWidth}
            title={ext.projectionTitle}
          >
            <Cmp
              pluginId={ext.pluginId}
              extensionId={ext.id}
              formFactor={formFactor}
              context={context}
            />
          </PluginSurface>
        )
      })}
    </div>
  )
}

/**
 * Shared lazy-activation hook for slot renderers (`PluginExtensionSlot` and
 * `PluginExtensionSlotWithOverflow`). Dispatches `onView:<point>` once per
 * manager instance + discovered plugin count so virtualized lists never replay
 * redundant activation scans.
 */
export function useLazySlotActivation(point: CanonicalExtensionPoint): void {
  // Primitive boolean selector avoids re-rendering every chat message slot on
  // unrelated boot capability updates.
  const runtimeRequested = useSyncExternalStore(
    subscribeBootCapabilities,
    getRuntimeRequested,
    getRuntimeRequested
  )

  useEffect(() => {
    let cancelled = false
    void import("@/lib/plugin/core/manager")
      .then(async ({ getPluginManager }) => {
        if (cancelled) return undefined
        if (runtimeRequested) {
          await ensureBootCapability("plugin-runtime")
          if (cancelled) return undefined
        }
        const manager = getPluginManager()
        const pluginCount = Object.keys(usePluginStore.getState().plugins).length
        const key = `${point}:${runtimeRequested ? "1" : "0"}`
        let seen = dispatchedViewPoints.get(manager)
        if (!seen) {
          seen = new Map()
          dispatchedViewPoints.set(manager, seen)
        }
        if (seen.get(key) === pluginCount) return undefined
        seen.set(key, pluginCount)
        try {
          return await manager.handleActivationEvent(`onView:${point}`)
        } catch (error) {
          if (seen.get(key) === pluginCount) seen.delete(key)
          throw error
        }
      })
      .catch(() => {
        // Plugin manager not initialized — nothing to activate.
      })
    return () => {
      cancelled = true
    }
  }, [point, runtimeRequested])
}

export function PluginExtensionSlot({ point, className, limit, fallback, context }: Props) {
  // Re-render whenever the registry mutates. Snapshot is the revision number
  // (a primitive — stable identity), not the registration array, so React's
  // "snapshot should be cached" check passes.
  useSyncExternalStore(subscribeExtensionChanges, getExtensionRevision, () => 0)
  useLazySlotActivation(point)

  const modules = moduleSlotEntries(point)
  const shownModules = typeof limit === "number" ? modules.slice(0, limit) : modules
  const hasPluginEntries =
    typeof hasRegisteredExtensionsForPoint === "function"
      ? hasRegisteredExtensionsForPoint(point)
      : true

  if (hasPluginEntries) {
    return (
      <PluginExtensionSlotActive
        point={point}
        className={className}
        limit={limit}
        fallback={fallback}
        context={context}
        shownModules={shownModules}
      />
    )
  }

  if (shownModules.length === 0) {
    return fallback ? <>{fallback}</> : null
  }

  const formFactor = getExtensionPointFormFactor(point)
  return (
    <div
      className={className}
      data-plugin-extension-slot={point}
      data-extension-count={shownModules.length}
      data-form-factor={formFactor}
      style={INLINE_SIZE_CONTAINER}
    >
      <ModuleSlotContributions entries={shownModules} formFactor={formFactor} context={context} />
    </div>
  )
}

/**
 * Reactive check for whether a UI extension point currently has at least one
 * visible (context-key gated) contribution, from a plugin or a module. Hosts use this to decide whether
 * to render surrounding chrome (a toolbar row, a bordered panel) that would
 * otherwise show empty when only a plugin — and no native content — occupies
 * the surface. Subscribes to the same registry + context-key revisions as
 * `PluginExtensionSlot`, so it stays in sync as plugins enable/disable and as
 * `when`-gated extensions appear/disappear.
 */
export function usePluginSlotHasExtensions(
  point: CanonicalExtensionPoint,
  context?: Readonly<Record<string, unknown>>
): boolean {
  useSyncExternalStore(subscribeExtensionChanges, getExtensionRevision, () => 0)
  useSyncExternalStore(subscribeContextKeys, getContextKeyRevision, () => 0)
  const plugins = useSurfaceProjections(point, context)
  return plugins.length > 0 || moduleSlotEntries(point).length > 0
}
