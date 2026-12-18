"use client"

/**
 * What one saved config value stands for (`describeConfigValue`): a literal,
 * a keychain secret or an environment reference, and whether the plugin reads
 * a real value there. Never a secret or an environment value. Follows the
 * keychain and environment caches and the person's approvals as they change.
 */

import { useCallback, useMemo, useSyncExternalStore } from "react"

import {
  describeConfigValue,
  subscribePluginConfigReferences,
  type PluginConfigPath,
  type PluginConfigValueDescription,
} from "@/lib/plugin/core/config-references"
import { subscribePluginUserOverrides } from "@/lib/plugin/core/plugin-user-overrides"

function subscribe(listener: () => void): () => void {
  const offReferences = subscribePluginConfigReferences(listener)
  const offOverrides = subscribePluginUserOverrides(() => listener())
  return () => {
    offReferences()
    offOverrides()
  }
}

export function usePluginConfigValueDescription(
  pluginId: string,
  path: string | PluginConfigPath,
  value: unknown
): PluginConfigValueDescription {
  const pathKey = JSON.stringify(typeof path === "string" ? [path] : path)
  // A string snapshot: equal descriptions compare equal, so React re-renders
  // only when what the person would see changed.
  const snapshot = useCallback(
    () =>
      JSON.stringify(
        describeConfigValue(value, { pluginId, path: JSON.parse(pathKey) as string[] })
      ),
    [pluginId, pathKey, value]
  )
  const serialized = useSyncExternalStore(subscribe, snapshot, snapshot)
  return useMemo(() => JSON.parse(serialized) as PluginConfigValueDescription, [serialized])
}
