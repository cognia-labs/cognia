"use client"

/**
 * The lane a runtime chip names (ADR-0268 §9): its conversation's own, or,
 * on the new-chat surface, the one the conversation it starts will take —
 * the welcome draft's engine pick (ADR-0270 §7), else its character's default
 * runtime, else the lane the next thread in the active workspace starts on.
 * `startNewSession` starts that thread from the same three sources, so the
 * chip and the thread it starts cannot disagree.
 */

import { useEffect } from "react"
import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import {
  hydratePreferredFirstEngine,
  resolveEffectiveRuntimeRef,
} from "@/lib/agent/session-runtime-choice"
import {
  selectNewThreadRuntimeRef,
  useAgentRuntimeStore,
  useRuntimeRefForSession,
} from "@/stores/agent/agent-runtime-store"
import { useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { newChatDraftLane } from "@/lib/chat/new-chat-draft"
import { useProjectStore } from "@/stores/project/project-store"
import { useSettingsStore } from "@/stores/settings/settings-store"

export function useLaneRuntimeRef(sessionId: string | undefined): AgentRuntimeRef {
  const sessionHasExplicitRef = useAgentRuntimeStore((state) =>
    Boolean(sessionId && state.sessionRuntimeRefs[sessionId])
  )
  const sessionRef = useRuntimeRefForSession(sessionId)
  const newThreadRef = useNewThreadDefaultRuntimeRef()
  const draftRef = useNewChatDraftStore((state) => newChatDraftLane(state.draft))
  if (sessionId) {
    return resolveEffectiveRuntimeRef(sessionRef, {
      explicitThreadChoice: sessionHasExplicitRef,
    })
  }
  return draftRef ?? newThreadRef
}

/**
 * The lane the welcome starts its conversation on when the person picks no
 * engine: the draft character's default runtime, else the workspace's next
 * lane. A welcome engine pick equal to it is no pick.
 */
export function useNewChatBaselineRuntimeRef(): AgentRuntimeRef {
  const newThreadRef = useNewThreadDefaultRuntimeRef()
  const characterRef = useNewChatDraftStore((state) => state.draft.characterRuntimeRef)
  return characterRef ?? newThreadRef
}

/**
 * The lane a new thread in the active workspace starts on when nobody picks
 * one for it: the default a welcome pick is compared with, and the one its
 * "Set as default" replaces.
 */
export function useNewThreadDefaultRuntimeRef(): AgentRuntimeRef {
  const projectId = useProjectStore((state) => state.activeProjectId)
  const runtimeRefChosen = useAgentRuntimeStore((state) => state.runtimeRefChosen)
  const hasProjectPick = useAgentRuntimeStore((state) =>
    Boolean(projectId && state.projectRuntimeRefs[projectId])
  )
  const rawRef = useAgentRuntimeStore((state) => selectNewThreadRuntimeRef(state, projectId))
  const settingsLoaded = useSettingsStore((state) => state.loaded)
  const anthropicSettings = useSettingsStore((state) => state.settings?.providerSettings?.anthropic)
  const mobileRuntimeMode = useSettingsStore((state) => state.settings?.mobileRuntimeMode)

  useEffect(() => {
    if (runtimeRefChosen || hasProjectPick) return
    void hydratePreferredFirstEngine()
  }, [
    runtimeRefChosen,
    hasProjectPick,
    settingsLoaded,
    anthropicSettings?.enabled,
    anthropicSettings?.apiKey,
    anthropicSettings?.baseURL,
    mobileRuntimeMode,
  ])

  return resolveEffectiveRuntimeRef(rawRef, {
    explicitThreadChoice: runtimeRefChosen || hasProjectPick,
  })
}
