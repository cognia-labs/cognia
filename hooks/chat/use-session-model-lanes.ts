"use client"

/**
 * What this device knows about the model each conversation runs on, for the
 * conversation lists' labels (`lib/chat/session-model-identity.ts`).
 *
 * The desktop rail, the phone drawer and the conversation filters all need the
 * same reads, and a list cannot call the composer's per-session hooks once per
 * row.
 */

import { useMemo } from "react"

import { useModelSelectionSettings } from "@/hooks/ai/use-model-settings"
import { useDerivedDefault } from "@/hooks/ai/use-provider-availability"
import { usePresetCatalog } from "@/hooks/agent/use-preset-catalog"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import { createModeModelReader } from "@/lib/chat/conversation-mode-model"
import type { SessionModelContext } from "@/lib/chat/session-model-identity"
import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"

export interface SessionModelLanes {
  /** Lanes this device recorded per conversation; absent ids never chose one here. */
  sessionRuntimeRefs: Readonly<Record<string, AgentRuntimeRef>>
  /** Everything about a row's model that is the same for every row. */
  modelContext: SessionModelContext
}

export function useSessionModelLanes(): SessionModelLanes {
  const sessionRuntimeRefs = useAgentRuntimeStore((s) => s.sessionRuntimeRefs)
  const defaultRuntimeRef = useAgentRuntimeStore((s) => s.runtimeRef)
  const agents = useExternalAgentStore((s) => s.agents)
  const settings = useModelSelectionSettings()
  const derivedDefault = useDerivedDefault(false)
  const sessionCompositions = useAgentRuntimeStore((s) => s.sessionCompositions)
  const defaultComposition = useAgentRuntimeStore((s) => s.defaultComposition)
  const presetCatalog = usePresetCatalog()
  const modeModelOf = useMemo(
    () => createModeModelReader(settings),
    // The modes and compositions are read from their stores, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [settings, sessionCompositions, defaultComposition, presetCatalog]
  )
  const modelContext = useMemo<SessionModelContext>(() => {
    const agent = (agentId: string) =>
      Object.hasOwn(agents, agentId) ? agents[agentId] : undefined
    return {
      defaultRuntimeRef,
      // A Host-owned agent carries its name on the ref.
      agentNameOf: (agentId) => agent(agentId)?.name,
      agentDefaultOf: (agentId) => {
        const local = agent(agentId)
        return local ? (local.cogniaModel ?? null) : undefined
      },
      modeModelOf,
      ...settings,
      derivedDefault,
    }
  }, [agents, defaultRuntimeRef, settings, derivedDefault, modeModelOf])
  return { sessionRuntimeRefs, modelContext }
}

/** The ref this device recorded for one conversation, or `undefined`. */
export function recordedRuntimeRef(
  refs: Readonly<Record<string, AgentRuntimeRef>>,
  sessionId: string
): AgentRuntimeRef | undefined {
  return Object.hasOwn(refs, sessionId) ? refs[sessionId] : undefined
}
