// Plugin-facing tray API. Mirrors `createContextMenuAPI` at
// `lib/plugin/core/context.ts:1266-1318` exactly — the contract is:
//
//   1. Namespace the user-supplied id as `<pluginId>:<localId>` so two
//      plugins can register the same local id without colliding.
//   2. Push the registration through `plugin_tray_item_register` (Rust
//      side) AND `registerTrayItem` (renderer-side registry, so the tray
//      builder can pick the item up).
//   3. Listen for `plugin-tray-item:<full id>` window events emitted when
//      the user clicks; invoke the supplied `onClick` callback.
//   4. Return a disposer that reverses all three steps.
//
// Permission gating: when the plugin doesn't declare the `"tray"`
// capability in its manifest, every call returns a no-op disposer.

"use client"

import { invoke } from "@tauri-apps/api/core"
import { loggers } from "@cognia/logging"
import { isTauri } from "@/lib/tauri"
import {
  withLogEgressSource,
  captureLogFailureSource,
  mergeLogEgressSources,
} from "@cognia/logging/context"
import { personalLogEgressSource } from "@/lib/execution/personal-egress"
import { pluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import type {
  PluginCapability,
  PluginTrayAPI,
  PluginTrayItemInput,
} from "@cognia/plugin-contract/types/plugin/plugin"
import { registerTrayItem, unregisterTrayItem } from "@/lib/tray/registry"
import { recordSilentFailure } from "../contracts/diagnostics-store"

interface CreateTrayAPIArgs {
  pluginId: string
  capabilities: readonly PluginCapability[]
}

export function createTrayAPI({ pluginId, capabilities }: CreateTrayAPIArgs): PluginTrayAPI {
  if (!capabilities.includes("tray")) return noopTrayAPI(pluginId)

  function registerOne(item: PluginTrayItemInput): () => void {
    const source = personalLogEgressSource(pluginExecutionContext(pluginId))
    const warn = (message: string, error: unknown) =>
      withLogEgressSource(
        mergeLogEgressSources(
          source,
          captureLogFailureSource(error),
          personalLogEgressSource(pluginExecutionContext(pluginId))
        ),
        () => loggers.tray.warn(message, { pluginId, itemId: fullId, error: String(error) })
      )
    const fullId = `${pluginId}:${item.id}`

    if (isTauri()) {
      invoke("plugin_tray_item_register", {
        pluginId,
        item: {
          id: fullId,
          label: item.label,
          icon: item.icon,
          when: item.when,
          category: item.category,
          accelerator: item.accelerator,
        },
      }).catch((error) => {
        warn("plugin_tray_item_register failed", error)
        recordSilentFailure(
          pluginId,
          {
            site: "tray.register",
            message: `Failed to register tray item ${fullId}`,
            expected: false,
          },
          error
        )
      })
    }

    // Mirror into the renderer-side registry so `all-commands.ts` picks it
    // up without a round-trip to Rust.
    registerTrayItem({
      id: fullId,
      pluginId,
      label: item.label,
      labelKey: item.labelKey,
      icon: item.icon,
      when: item.when,
      category: item.category,
      accelerator: item.accelerator,
      run: item.onClick,
    })

    const listener = () => {
      try {
        item.onClick()
      } catch (err) {
        warn("plugin tray onClick threw", err)
      }
    }
    window.addEventListener(`plugin-tray-item:${fullId}`, listener)

    return () => {
      window.removeEventListener(`plugin-tray-item:${fullId}`, listener)
      unregisterTrayItem(fullId)
      if (isTauri()) {
        invoke("plugin_tray_item_unregister", { pluginId, itemId: fullId }).catch((error) => {
          warn("plugin_tray_item_unregister failed", error)
          recordSilentFailure(
            pluginId,
            {
              site: "tray.unregister",
              message: `Failed to unregister tray item ${fullId}`,
              expected: false,
            },
            error
          )
        })
      }
    }
  }

  return {
    register: registerOne,
    registerMany: (items: PluginTrayItemInput[]) => {
      const disposers = items.map(registerOne)
      return () => disposers.forEach((d) => d())
    },
  }
}

function noopTrayAPI(pluginId: string): PluginTrayAPI {
  const warnOnce = createWarnOnce(pluginId)
  return {
    register: () => {
      warnOnce()
      return () => {}
    },
    registerMany: () => {
      warnOnce()
      return () => {}
    },
  }
}

function createWarnOnce(pluginId: string): () => void {
  let warned = false
  return () => {
    if (warned) return
    warned = true
    loggers.tray.warn(
      "plugin tried to register tray item without the 'tray' capability — declare it in plugin.json",
      { pluginId }
    )
  }
}
