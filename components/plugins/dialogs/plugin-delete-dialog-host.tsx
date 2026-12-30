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
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react"
import {
  hasAuthProviderOwnership,
  subscribeAuthProviders,
} from "@/lib/plugin/auth/auth-provider-registry"

import { PluginDeleteDialog } from "./plugin-delete-dialog"

export function PluginDeleteDialogHost() {
  const target = usePluginsStore((s) => s.deleteTarget)
  const revision = usePluginsStore((s) => s.deleteRevision)
  if (!target) return null
  return <PluginDeleteDialogHostOpen key={revision} target={target} revision={revision} />
}

function PluginDeleteDialogHostOpen({
  target,
  revision,
}: {
  target: NonNullable<ReturnType<typeof usePluginsStore.getState>["deleteTarget"]>
  revision: number
}) {
  const pending = useRef(false)
  useLayoutEffect(
    () => () => {
      const panel = usePluginsStore.getState()
      if (pending.current && panel.deleteRevision === revision) panel.setDeleteTarget(null)
    },
    [revision]
  )
  const uninstall = usePluginUninstall()
  const declaresAuth = usePluginStore((s) => {
    const manifest = s.plugins[target.pluginId]?.manifest
    return (
      Object.keys(manifest?.providesServices ?? {}).some((service) =>
        service.startsWith("auth.")
      ) || Boolean(manifest?.authProviders?.length)
    )
  })
  const pluginsMap = usePluginStore((s) => s.plugins)
  const impact = useMemo(() => {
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
  }, [pluginsMap, target.pluginId])
  const ownsAuth = useSyncExternalStore(
    subscribeAuthProviders,
    () => hasAuthProviderOwnership(target.pluginId),
    () => false
  )

  const advance = () => {
    const panel = usePluginsStore.getState()
    if (panel.deleteRevision === revision) panel.advanceDeleteQueue()
  }

  return (
    <PluginDeleteDialog
      open={true}
      pluginName={target.name}
      providesAuth={declaresAuth || ownsAuth}
      requiredDependents={impact.requiredDependents}
      serviceConsumers={impact.serviceConsumers}
      libraryExportCount={impact.libraryExportCount}
      onCancel={advance}
      onConfirm={async ({ cascade }) => {
        if (usePluginsStore.getState().deleteRevision !== revision) return
        // Failure is reported by the hook's toast; the queue still moves on so
        // one plugin that refuses to uninstall doesn't strand the rest.
        pending.current = true
        await uninstall(target, { cascade })
        pending.current = false
        advance()
      }}
    />
  )
}
