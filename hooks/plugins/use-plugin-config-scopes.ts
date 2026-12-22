"use client"

/**
 * A plugin's configuration in both scopes (global, and the active
 * workspace's cogset) for the Configure tab, with the writes the tab needs.
 * Reloads when the plugin's row, any cogset, the applied cogset or the active
 * workspace changes, so an edit made elsewhere shows up. UI-agnostic: errors
 * are returned (and rethrown by the writes) as `PluginSettingsError` for the
 * caller to translate by `code`.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { getDb } from "@/lib/db/schema"
import {
  approvePluginConfigEnvReference,
  getPluginConfigScopes,
  resetPluginConfigField,
  savePluginConfig,
  type PluginConfigScopes,
  type PluginConfigTarget,
} from "@/lib/plugin/cogset/config-scopes"
import type { PluginConfigPath } from "@/lib/plugin/core/config-references"
import { useProjectStore } from "@/stores/project/project-store"
import { COGSET_STATE_ID } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

export interface UsePluginConfigScopes {
  /** Null while the first load runs, without a plugin, or after a failed load. */
  scopes: PluginConfigScopes | null
  loading: boolean
  /** The last failed load or write. */
  error: unknown
  /** A write is in flight. */
  saving: boolean
  refresh: () => Promise<void>
  save: (target: PluginConfigTarget, config: Record<string, unknown>) => Promise<PluginConfigScopes>
  resetField: (
    target: PluginConfigTarget,
    path: string | PluginConfigPath
  ) => Promise<PluginConfigScopes>
  approveEnvReference: (
    target: PluginConfigTarget,
    path: string | PluginConfigPath
  ) => Promise<PluginConfigScopes>
}

interface Loaded {
  pluginId: string
  scopes: PluginConfigScopes | null
  error: unknown
}

/** Changes whenever something the scopes are read from changes. */
function useScopesStamp(pluginId: string | null | undefined): string | undefined {
  const activeProjectId = useProjectStore((s) => s.activeProjectId)
  const binding = useProjectStore(
    (s) => s.projects.find((project) => project.id === s.activeProjectId)?.pluginCogsetId
  )
  const rows = useLiveQuery(async () => {
    if (!pluginId) return ""
    const db = getDb()
    const [row, cogsets, state] = await Promise.all([
      db.plugins.get(pluginId),
      db.pluginCogsets.toArray(),
      db.pluginCogsetState.get(COGSET_STATE_ID),
    ])
    return JSON.stringify([
      row?.updatedAt,
      row?.config,
      cogsets.map((cogset) => [cogset.id, cogset.updatedAt]),
      state?.appliedCogsetId,
    ])
  }, [pluginId])
  return rows === undefined ? undefined : JSON.stringify([rows, activeProjectId, binding])
}

export function usePluginConfigScopes(pluginId: string | null | undefined): UsePluginConfigScopes {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [saving, setSaving] = useState(0)
  const stamp = useScopesStamp(pluginId)
  // The latest read or write wins; a slower earlier one never overwrites it.
  const ticket = useRef(0)

  const fetchScopes = useCallback(async (id: string, mine: number): Promise<void> => {
    try {
      const scopes = await getPluginConfigScopes(id)
      if (mine === ticket.current) setLoaded({ pluginId: id, scopes, error: null })
    } catch (error) {
      if (mine === ticket.current) setLoaded({ pluginId: id, scopes: null, error })
    }
  }, [])

  useEffect(() => {
    if (!pluginId || stamp === undefined) return
    void fetchScopes(pluginId, ++ticket.current)
  }, [pluginId, stamp, fetchScopes])

  const refresh = useCallback(async () => {
    if (pluginId) await fetchScopes(pluginId, ++ticket.current)
  }, [pluginId, fetchScopes])

  const write = useCallback(
    async (work: (id: string) => Promise<PluginConfigScopes>): Promise<PluginConfigScopes> => {
      if (!pluginId) throw new Error("usePluginConfigScopes: no plugin")
      const mine = ++ticket.current
      setSaving((count) => count + 1)
      try {
        const scopes = await work(pluginId)
        if (mine === ticket.current) setLoaded({ pluginId, scopes, error: null })
        return scopes
      } catch (error) {
        if (mine === ticket.current) {
          setLoaded((previous) => ({
            pluginId,
            scopes: previous?.pluginId === pluginId ? previous.scopes : null,
            error,
          }))
        }
        throw error
      } finally {
        setSaving((count) => count - 1)
      }
    },
    [pluginId]
  )

  const save = useCallback(
    (target: PluginConfigTarget, config: Record<string, unknown>) =>
      write((id) => savePluginConfig(id, target, config)),
    [write]
  )
  const resetField = useCallback(
    (target: PluginConfigTarget, path: string | PluginConfigPath) =>
      write((id) => resetPluginConfigField(id, target, path)),
    [write]
  )
  const approveEnvReference = useCallback(
    (target: PluginConfigTarget, path: string | PluginConfigPath) =>
      write((id) => approvePluginConfigEnvReference(id, target, path)),
    [write]
  )

  const current = pluginId && loaded?.pluginId === pluginId ? loaded : null
  return {
    scopes: current?.scopes ?? null,
    loading: !!pluginId && current === null,
    error: current?.error ?? null,
    saving: saving > 0,
    refresh,
    save,
    resetField,
    approveEnvReference,
  }
}
