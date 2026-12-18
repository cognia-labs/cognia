"use client"

/**
 * A plugin's agent tools with their estimated context cost and on/off state,
 * for the Capabilities tab, and the switch for one tool. Reloads when the
 * plugin registers or drops tools, and when its overrides change anywhere.
 * UI-agnostic: a refused switch rejects with a `PluginSettingsError`.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import {
  getPluginCapabilityBudget,
  setPluginToolEnabled,
  type PluginCapabilityBudget,
} from "@/lib/plugin/core/plugin-capability-budget"
import { subscribePluginUserOverrides } from "@/lib/plugin/core/plugin-user-overrides"
import { usePluginStore } from "@/stores/plugin-runtime"

export interface UsePluginCapabilityBudget {
  budget: PluginCapabilityBudget | null
  loading: boolean
  error: unknown
  /** Tools whose switch is being saved. */
  pendingTools: string[]
  refresh: () => Promise<void>
  setToolEnabled: (toolName: string, enabled: boolean) => Promise<PluginCapabilityBudget>
}

interface Loaded {
  pluginId: string
  budget: PluginCapabilityBudget | null
  error: unknown
}

export function usePluginCapabilityBudget(
  pluginId: string | null | undefined
): UsePluginCapabilityBudget {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [pending, setPending] = useState<{ pluginId: string; tools: string[] } | null>(null)
  const [revision, setRevision] = useState(0)
  const ticket = useRef(0)
  const status = usePluginStore((s) => (pluginId ? s.plugins[pluginId]?.status : undefined))
  const tools = usePluginStore((s) => (pluginId ? s.plugins[pluginId]?.tools : undefined))

  const fetchBudget = useCallback(async (id: string, mine: number): Promise<void> => {
    try {
      const budget = await getPluginCapabilityBudget(id)
      if (mine === ticket.current) setLoaded({ pluginId: id, budget, error: null })
    } catch (error) {
      if (mine === ticket.current) setLoaded({ pluginId: id, budget: null, error })
    }
  }, [])

  useEffect(() => {
    if (!pluginId) return
    void fetchBudget(pluginId, ++ticket.current)
  }, [pluginId, status, tools, revision, fetchBudget])

  useEffect(() => {
    if (!pluginId) return
    return subscribePluginUserOverrides((changed) => {
      if (changed === pluginId) setRevision((value) => value + 1)
    })
  }, [pluginId])

  const refresh = useCallback(async () => {
    if (pluginId) await fetchBudget(pluginId, ++ticket.current)
  }, [pluginId, fetchBudget])

  const setToolEnabled = useCallback(
    async (toolName: string, enabled: boolean): Promise<PluginCapabilityBudget> => {
      if (!pluginId) throw new Error("usePluginCapabilityBudget: no plugin")
      setPending((previous) => ({
        pluginId,
        tools: [...(previous?.pluginId === pluginId ? previous.tools : []), toolName],
      }))
      try {
        const budget = await setPluginToolEnabled(pluginId, toolName, enabled)
        ++ticket.current
        setLoaded({ pluginId, budget, error: null })
        return budget
      } finally {
        setPending((previous) => {
          if (previous?.pluginId !== pluginId) return previous
          const index = previous.tools.indexOf(toolName)
          if (index === -1) return previous
          return {
            pluginId,
            tools: [...previous.tools.slice(0, index), ...previous.tools.slice(index + 1)],
          }
        })
      }
    },
    [pluginId]
  )

  const current = pluginId && loaded?.pluginId === pluginId ? loaded : null
  return {
    budget: current?.budget ?? null,
    loading: !!pluginId && current === null,
    error: current?.error ?? null,
    pendingTools: pluginId && pending?.pluginId === pluginId ? pending.tools : [],
    refresh,
    setToolEnabled,
  }
}
