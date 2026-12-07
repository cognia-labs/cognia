"use client"

/**
 * The lane a runtime chip names (ADR-0268 §9): its conversation's own, or,
 * on the new-chat surface, the one the next thread in the active workspace
 * starts on. `newThreadRuntimeChoice` seeds that thread from the same
 * selector, so the chip and the thread it starts cannot disagree.
 */

import type { AgentRuntimeRef } from "@/lib/ai/agent/runtime-catalog/types"
import {
  selectNewThreadRuntimeRef,
  useAgentRuntimeStore,
  useRuntimeRefForSession,
} from "@/stores/agent/agent-runtime-store"
import { useProjectStore } from "@/stores/project/project-store"

export function useLaneRuntimeRef(sessionId: string | undefined): AgentRuntimeRef {
  const sessionRef = useRuntimeRefForSession(sessionId)
  const projectId = useProjectStore((state) => state.activeProjectId)
  const newThreadRef = useAgentRuntimeStore((state) => selectNewThreadRuntimeRef(state, projectId))
  return sessionId ? sessionRef : newThreadRef
}
