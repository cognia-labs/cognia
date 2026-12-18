"use client"

/**
 * A plugin's network allowlist as declared, the person's additions and
 * removals, and what every gate enforces, for the Permissions tab, with the
 * write. Reloads when the plugin's overrides change anywhere.
 * `reloadRequired` stays set after a save that a running webview or Node
 * process will only pick up on its next load. UI-agnostic: a refused edit
 * rejects with a `PluginSettingsError` (`invalid-domain` names the entries).
 */

import { useCallback, useEffect, useRef, useState } from "react"

import {
  getPluginNetworkAllowlist,
  updatePluginNetworkAllowlist,
  type PluginNetworkAllowlistUpdate,
  type PluginNetworkAllowlistView,
} from "@/lib/plugin/core/plugin-network-allowlist"
import { subscribePluginUserOverrides } from "@/lib/plugin/core/plugin-user-overrides"

export interface UsePluginNetworkAllowlist {
  allowlist: PluginNetworkAllowlistView | null
  loading: boolean
  error: unknown
  saving: boolean
  /** The last save reached a surface that keeps its list until the plugin reloads. */
  reloadRequired: boolean
  refresh: () => Promise<void>
  update: (edits: {
    added: readonly string[]
    removed: readonly string[]
  }) => Promise<PluginNetworkAllowlistUpdate>
}

interface Loaded {
  pluginId: string
  allowlist: PluginNetworkAllowlistView | null
  error: unknown
}

export function usePluginNetworkAllowlist(
  pluginId: string | null | undefined
): UsePluginNetworkAllowlist {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [saving, setSaving] = useState(0)
  const [reloadFor, setReloadFor] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const ticket = useRef(0)

  const fetchAllowlist = useCallback(async (id: string, mine: number): Promise<void> => {
    try {
      const allowlist = await getPluginNetworkAllowlist(id)
      if (mine === ticket.current) setLoaded({ pluginId: id, allowlist, error: null })
    } catch (error) {
      if (mine === ticket.current) setLoaded({ pluginId: id, allowlist: null, error })
    }
  }, [])

  useEffect(() => {
    if (!pluginId) return
    void fetchAllowlist(pluginId, ++ticket.current)
  }, [pluginId, revision, fetchAllowlist])

  useEffect(() => {
    if (!pluginId) return
    return subscribePluginUserOverrides((changed) => {
      if (changed === pluginId) setRevision((value) => value + 1)
    })
  }, [pluginId])

  const refresh = useCallback(async () => {
    if (pluginId) await fetchAllowlist(pluginId, ++ticket.current)
  }, [pluginId, fetchAllowlist])

  const update = useCallback(
    async (edits: {
      added: readonly string[]
      removed: readonly string[]
    }): Promise<PluginNetworkAllowlistUpdate> => {
      if (!pluginId) throw new Error("usePluginNetworkAllowlist: no plugin")
      setSaving((count) => count + 1)
      try {
        const next = await updatePluginNetworkAllowlist(pluginId, edits)
        ++ticket.current
        const { reloadRequired, ...allowlist } = next
        setLoaded({ pluginId, allowlist, error: null })
        if (reloadRequired) setReloadFor(pluginId)
        return next
      } finally {
        setSaving((count) => count - 1)
      }
    },
    [pluginId]
  )

  const current = pluginId && loaded?.pluginId === pluginId ? loaded : null
  return {
    allowlist: current?.allowlist ?? null,
    loading: !!pluginId && current === null,
    error: current?.error ?? null,
    saving: saving > 0,
    reloadRequired: !!pluginId && reloadFor === pluginId,
    refresh,
    update,
  }
}
