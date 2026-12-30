"use client"

/**
 * The React face of the one plugin uninstall path
 * (`lib/plugin/lifecycle/uninstall-plugin.ts`): which hosts may uninstall a
 * row at all, and the toasts and panel state around an uninstall.
 */

import { useCallback, useLayoutEffect, useRef } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import type { PluginRow } from "@/lib/db/plugin-types"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { isBuiltinPlugin } from "@/lib/plugin/origin/install-origin"
import { capturePluginRuntimeOwner } from "@/lib/plugin/security/account-runtime-gate"
import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"
import {
  pluginPackageRoute,
  type PluginPackageBlock,
} from "@/lib/plugin/lifecycle/paired-host-packages"
import {
  uninstallPluginForHost,
  type UninstallPluginOptions,
} from "@/lib/plugin/lifecycle/uninstall-plugin"
import { usePluginsStore } from "@/stores/plugins"

import { pluginDetailHref } from "./plugin-links"
import { usePluginErrorMessage } from "./use-plugin-error-message"

export type PluginUninstallBlockReason = "builtin" | PluginPackageBlock

/**
 * Why `row` cannot be uninstalled from here, or `null` when it can. A paired
 * client asks its Host, so what stops it is that Host's connection or answer.
 */
export function pluginUninstallBlockReason(
  row: (Pick<PluginRow, "source"> & Partial<Pick<PluginRow, "path">>) | null | undefined
): PluginUninstallBlockReason | null {
  if (isBuiltinPlugin(row)) return "builtin"
  if (!isMirroredPluginClient()) return null
  const route = pluginPackageRoute("uninstall")
  return route.kind === "blocked" ? route.reason : null
}

export interface PluginUninstallTarget {
  pluginId: string
  name: string
}

/**
 * The React face of {@link uninstallPluginForHost}: toasts the outcome, and on
 * success clears every piece of panel state that still points at the plugin
 * (the open detail pane and the batch selection). Resolves `true` on success.
 */
export function usePluginUninstall(): (
  target: PluginUninstallTarget,
  options?: UninstallPluginOptions
) => Promise<boolean> {
  const t = useTranslations("plugins.lifecycleFeedback")
  const describe = usePluginErrorMessage()
  const router = useRouter()
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  return useCallback(
    async (target, options = {}) => {
      const owner = capturePluginRuntimeOwner()
      const current = () => mounted.current && !owner.signal.aborted
      try {
        if (!current()) return false
        await uninstallPluginForHost(target.pluginId, options)
      } catch (error) {
        // Called off while the Host waited for approval: nothing failed.
        if (!current() || error instanceof PluginInstallCancelledError) return false
        toast.error(t("uninstallFailed", { name: target.name }), {
          description: describe(error),
          action: {
            label: t("viewDetails"),
            onClick: () => router.push(pluginDetailHref(target.pluginId)),
          },
        })
        return false
      } finally {
        owner.dispose()
      }
      if (!current()) return true
      const panel = usePluginsStore.getState()
      if (panel.detailPluginId === target.pluginId) panel.closeDetail()
      if (panel.selection.has(target.pluginId)) panel.toggleSelection(target.pluginId)
      toast.success(t("uninstalled", { name: target.name }))
      return true
    },
    [t, describe, router]
  )
}
