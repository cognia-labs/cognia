"use client"

/**
 * Who installs and removes plugins for this client, and in the user's words why
 * nobody does. Follows the Host's connection, so a button comes back when the
 * Host does.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"

import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import {
  pluginPackageRoute,
  type PluginPackageChange,
  type PluginPackageRoute,
} from "@/lib/plugin/lifecycle/paired-host-packages"

export interface UsePluginPackageRoute {
  route: PluginPackageRoute
  /** Localized reason when `route` is blocked, otherwise null. */
  blockedText: string | null
}

export function usePluginPackageRoute(change: PluginPackageChange): UsePluginPackageRoute {
  const t = useTranslations("plugins.compatibility.packageBlocked")
  const snapshot = useRuntimeSnapshot()
  const route = useMemo(() => pluginPackageRoute(change, snapshot), [change, snapshot])
  return { route, blockedText: route.kind === "blocked" ? t(route.reason) : null }
}
