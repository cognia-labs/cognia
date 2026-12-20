"use client"

import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react"
import {
  getExtensionRevision,
  getExtensionsForPoint,
  subscribeExtensionChanges,
} from "@/lib/plugin/api/extension-api"
import {
  getInterceptorRevision,
  hasInterceptors,
  resolveInterceptorChain,
  subscribeInterceptorChanges,
} from "@/lib/plugin/interceptors/registry"
import { projectPluginSurface } from "@/lib/plugin/interceptors/consumers"
import type { CanonicalExtensionPoint } from "@/lib/plugin/contracts/plugin-points"
import type { ExtensionRegistration } from "@cognia/plugin-contract/types/plugin/plugin"
import { usePluginStore } from "@/stores/plugin-runtime"

type ProjectedExtension = ExtensionRegistration & { projectionTitle?: string }

const EMPTY_PROJECTIONS: ProjectedExtension[] = []

/** Share asynchronous DTO projection while component functions remain in the extension registry. */
export function useSurfaceProjections(
  point: CanonicalExtensionPoint,
  context?: Readonly<Record<string, unknown>>
) {
  const instanceId = useId()
  const revision = useSyncExternalStore(subscribeExtensionChanges, getExtensionRevision, () => 0)
  const interceptorRevision = useSyncExternalStore(
    subscribeInterceptorChanges,
    getInterceptorRevision,
    () => 0
  )
  const all = getExtensionsForPoint(point)
  const hasEntries = all.length > 0
  const active = hasEntries && hasInterceptors("ui.surface.project")

  // Subscribe only to a primitive owner-status fingerprint for plugins actually
  // contributing to this point, preventing global re-render fan-out when
  // unrelated plugins mutate `usePluginStore.plugins`.
  const owners = usePluginStore((state) => {
    if (!active) return ""
    let key = ""
    for (let i = 0; i < all.length; i++) {
      const ext = all[i]
      if (i > 0) key += ";"
      key += `${ext.id}:${state.plugins[ext.pluginId]?.status ?? "activating"}`
    }
    return key
  })

  const decorators = active
    ? resolveInterceptorChain("ui.surface.project")
        .ordered.map((entry) => `${entry.registrationId}:${entry.generation}`)
        .join(";")
    : ""

  // Only serialize `context` when an active projection interceptor actually
  // consumes it — avoids 60fps `JSON.stringify(tp.input)` on streaming tool
  // calls when no `ui.surface.project` interceptor is registered.
  let contextJson = "null"
  if (active) {
    try {
      contextJson = JSON.stringify(context) ?? "null"
    } catch {
      contextJson = "null"
    }
  }

  const key = active
    ? JSON.stringify([point, revision, interceptorRevision, contextJson, owners, decorators, true])
    : ""
  const [result, setResult] = useState<{ key: string; values: Map<string, string | undefined> }>()
  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    const entries = getExtensionsForPoint(point)
    void Promise.all(
      entries.map(async (ext) => {
        try {
          const value = await projectPluginSurface(
            {
              point,
              pluginId: ext.pluginId,
              extensionId: ext.id,
              context: JSON.parse(contextJson) ?? undefined,
              presentation: { hidden: false },
            },
            {
              operationId: `surface:${instanceId}:${point}:${ext.id}:${key}`,
              signal: controller.signal,
            }
          )
          return value.presentation.hidden
            ? undefined
            : ([ext.id, value.presentation.title] as const)
        } catch {
          // Strict failures suppress the surface; the canonical dispatcher already handles fail-open.
          return undefined
        }
      })
    ).then((values) => {
      if (!controller.signal.aborted)
        setResult({ key, values: new Map(values.filter((value) => value !== undefined)) })
    })
    return () => controller.abort()
  }, [active, contextJson, key, point, instanceId])

  return useMemo(() => {
    if (!hasEntries) return EMPTY_PROJECTIONS
    const projected: ProjectedExtension[] = !active
      ? all
      : result?.key === key
        ? all
            .filter((ext) => result.values.has(ext.id))
            .map((ext) => ({ ...ext, projectionTitle: result.values.get(ext.id) }))
        : []
    if (projected.length === 0) return EMPTY_PROJECTIONS
    return [...projected].sort((a, b) => (b.options.priority ?? 0) - (a.options.priority ?? 0))
  }, [hasEntries, active, all, result, key])
}
