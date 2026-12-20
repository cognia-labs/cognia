/**
 * A plugin's `ctx.a2ui`: surfaces it creates and feeds through the A2UI
 * store, and the components and templates it registers through the plugin
 * A2UI bridge (`./plugin-bridge.ts`), which the a2ui module's plugin API
 * keeps one of per plugin manager.
 */

import type {
  A2UITemplateDef,
  PluginA2UIAPI,
  PluginA2UIComponent,
} from "@cognia/plugin-contract/types/plugin/index"
import type { A2UIComponent, A2UISurfaceType } from "@cognia/plugin-contract/types/artifact/a2ui"
import { useA2UIStore } from "@/stores/a2ui"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import type { PluginA2UIBridge } from "./plugin-bridge"

/** Track A2UI surface ownership per plugin so plugins cannot read/mutate/delete host or sibling surfaces. */
const surfaceOwnerById = new Map<string, string>()
const ownedSurfacesByPlugin = new Map<string, Set<string>>()

function assertSurfaceOwnership(pluginId: string, surfaceId: string, op: string): void {
  const owner = surfaceOwnerById.get(surfaceId)
  if (owner !== pluginId) {
    throw new Error(
      `Plugin "${pluginId}" cannot ${op} A2UI surface "${surfaceId}" — surface is not owned by this plugin`
    )
  }
}

/** Delete every A2UI surface created by `pluginId` when the plugin unloads. */
export function clearA2UISurfacesForPlugin(pluginId: string): void {
  const owned = ownedSurfacesByPlugin.get(pluginId)
  if (!owned) return
  const store = useA2UIStore.getState()
  for (const id of owned) {
    if (surfaceOwnerById.get(id) === pluginId) {
      surfaceOwnerById.delete(id)
      store.deleteSurface(id)
    }
  }
  ownedSurfacesByPlugin.delete(pluginId)
}

/** Test-only reset for surface ownership tracking. */
export function __resetA2UISurfaceOwnershipForTesting(): void {
  surfaceOwnerById.clear()
  ownedSurfacesByPlugin.clear()
}

export function createA2UIAPI(pluginId: string, bridge: () => PluginA2UIBridge): PluginA2UIAPI {
  const api: PluginA2UIAPI = {
    createSurface: (id: string, type: A2UISurfaceType, options?: { title?: string }) => {
      const store = useA2UIStore.getState()
      const existingOwner = surfaceOwnerById.get(id)
      if (existingOwner && existingOwner !== pluginId) {
        throw new Error(
          `Plugin "${pluginId}" cannot create A2UI surface "${id}" — already owned by "${existingOwner}"`
        )
      }
      if (!existingOwner && store.getSurface(id)) {
        throw new Error(`Plugin "${pluginId}" cannot overwrite host-owned A2UI surface "${id}"`)
      }
      store.createSurface(id, type, options)
      surfaceOwnerById.set(id, pluginId)
      const owned = ownedSurfacesByPlugin.get(pluginId) ?? new Set<string>()
      owned.add(id)
      ownedSurfacesByPlugin.set(pluginId, owned)
    },

    deleteSurface: (id: string) => {
      assertSurfaceOwnership(pluginId, id, "delete")
      useA2UIStore.getState().deleteSurface(id)
      surfaceOwnerById.delete(id)
      const owned = ownedSurfacesByPlugin.get(pluginId)
      if (owned) {
        owned.delete(id)
        if (owned.size === 0) ownedSurfacesByPlugin.delete(pluginId)
      }
    },

    updateComponents: (surfaceId: string, components: A2UIComponent[]) => {
      assertSurfaceOwnership(pluginId, surfaceId, "update components on")
      useA2UIStore.getState().processMessage({
        type: "updateComponents",
        surfaceId,
        components,
      })
    },

    setReady: (surfaceId: string) => {
      assertSurfaceOwnership(pluginId, surfaceId, "mark ready")
      useA2UIStore.getState().processMessage({ type: "surfaceReady", surfaceId })
    },

    updateDataModel: (surfaceId: string, data: Record<string, unknown>, merge = true) => {
      assertSurfaceOwnership(pluginId, surfaceId, "update data model on")
      useA2UIStore.getState().processMessage({
        type: "dataModelUpdate",
        surfaceId,
        data,
        merge,
      })
    },

    getSurface: (id: string) => {
      if (surfaceOwnerById.get(id) !== pluginId) return undefined
      return useA2UIStore.getState().getSurface(id)
    },

    registerComponent: (component: PluginA2UIComponent) => {
      bridge().registerComponent(pluginId, component)
    },

    registerTemplate: (template: A2UITemplateDef) => {
      bridge().registerTemplate(pluginId, template)
    },
  }

  return createGuardedAPI(
    pluginId,
    api,
    {
      createSurface: "extension:ui",
      deleteSurface: "extension:ui",
      updateComponents: "extension:ui",
      setReady: "extension:ui",
      updateDataModel: "extension:ui",
      getSurface: "extension:ui",
      registerComponent: "extension:ui",
      registerTemplate: "extension:ui",
    },
    {
      consentExempt: [
        "createSurface",
        "deleteSurface",
        "updateComponents",
        "setReady",
        "updateDataModel",
        "getSurface",
        "registerComponent",
        "registerTemplate",
      ],
    }
  )
}
