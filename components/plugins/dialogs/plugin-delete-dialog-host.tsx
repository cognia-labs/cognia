"use client"

// Store-driven host for the uninstall confirmation.
//
// Lived inside `plugin-panel.tsx` until the phone body needed the same
// dialog. The uninstall itself (manager teardown, file removal, scheduled-job
// cleanup, the Dexie row, the optional cascade) lives in
// `usePluginUninstall` / `uninstallPluginForHost` so the Library, the detail
// header, the batch bar and the marketplace all run the same one. This host
// owns only the queue: it advances EXACTLY once per answer — after the
// uninstall settles on confirm, or on dismiss — so a batch uninstall walks
// every selected plugin instead of skipping every other one.

import { usePluginUninstall } from "@/hooks/plugins/use-plugin-uninstall"
import { usePluginsStore } from "@/stores/plugins"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import { useMemo, useSyncExternalStore } from "react"
import {
  hasAuthProviderOwnership,
  subscribeAuthProviders,
} from "@/lib/plugin/auth/auth-provider-registry"

import { PluginDeleteDialog } from "./plugin-delete-dialog"

export function PluginDeleteDialogHost() {
  const target = usePluginsStore((s) => s.deleteTarget)
  const setDeleteTarget = usePluginsStore((s) => s.setDeleteTarget)
  const advanceDeleteQueue = usePluginsStore((s) => s.advanceDeleteQueue)
  const uninstall = usePluginUninstall()
  const declaresAuth = usePluginStore((s) => {
    const manifest = target ? s.plugins[target.pluginId]?.manifest : undefined
    return (
      Object.keys(manifest?.providesServices ?? {}).some((service) =>
        service.startsWith("auth.")
      ) || Boolean(manifest?.authProviders?.length)
    )
  })
  const pluginsMap = usePluginStore((s) => s.plugins)
  const impact = useMemo(() => {
    if (!target) {
      return {
        requiredDependents: [] as string[],
        serviceConsumers: [] as string[],
        libraryExportCount: 0,
      }
    }
    const targetManifest = pluginsMap[target.pluginId]?.manifest
    const providedServices = new Set(Object.keys(targetManifest?.providesServices ?? {}))
    const requiredDependents: string[] = []
    const serviceConsumers: string[] = []
    for (const [id, plugin] of Object.entries(pluginsMap)) {
      if (id === target.pluginId) continue
      const deps = plugin.manifest.dependencies
      if (deps && Object.prototype.hasOwnProperty.call(deps, target.pluginId)) {
        requiredDependents.push(id)
      }
      if (providedServices.size > 0) {
        const reqSvc = Object.keys(plugin.manifest.requiresServices ?? {})
        const optSvc = Object.keys(plugin.manifest.optionalServices ?? {})
        if ([...reqSvc, ...optSvc].some((svc) => providedServices.has(svc))) {
          serviceConsumers.push(id)
        }
      }
    }
    const libraryExportCount =
      Object.keys(targetManifest?.library?.rpc ?? {}).length +
      Object.keys(targetManifest?.library?.modules ?? {}).length
    return {
      requiredDependents: requiredDependents.sort(),
      serviceConsumers: serviceConsumers.sort(),
      libraryExportCount,
    }
  }, [pluginsMap, target])
  const ownsAuth = useSyncExternalStore(
    subscribeAuthProviders,
    () => (target ? hasAuthProviderOwnership(target.pluginId) : false),
    () => false
  )

  // Reads the queue at call time rather than from a render-time snapshot: the
  // answer can land after the queue changed (a batch bar dismissal clears it).
  const advance = () => {
    if (usePluginsStore.getState().deleteQueue.length > 0) advanceDeleteQueue()
    else setDeleteTarget(null)
  }

  return (
    <PluginDeleteDialog
      // Remounted per target so the cascade box and pending state start fresh
      // for each plugin a batch walks through.
      key={target?.pluginId ?? "none"}
      open={target !== null}
      pluginName={target?.name ?? ""}
      providesAuth={declaresAuth || ownsAuth}
      requiredDependents={impact.requiredDependents}
      serviceConsumers={impact.serviceConsumers}
      libraryExportCount={impact.libraryExportCount}
      onCancel={advance}
      onConfirm={async ({ cascade }) => {
        if (!target) return
        // Failure is reported by the hook's toast; the queue still moves on so
        // one plugin that refuses to uninstall doesn't strand the rest.
        await uninstall(target, { cascade })
        advance()
      }}
    />
  )
}
