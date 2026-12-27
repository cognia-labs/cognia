"use client"

/**
 * One conversation's context window — occupancy, composition and compaction
 * policy — resolved exactly as the composer's context ring resolves it.
 *
 * The ring reads the active session's store messages and is mounted in the
 * composer; the conversation's Usage & context panel lives in the dock and gets
 * its messages from the dock's inputs. Both resolve through the same pure
 * helpers (`resolveContextWindowUsage`, `resolveContextBreakdown`,
 * `resolveAutoCompaction`), so the panel and the ring cannot show two numbers.
 */

import { useMemo } from "react"
import type { UIMessage } from "ai"

import { useComposerModel, type ComposerModelSession } from "@/hooks/chat/use-composer-model"
import { useSdkContextUsage } from "@/hooks/chat/use-sdk-context-usage"
import { resolveModelContextLength } from "@/lib/ai/model-options"
import {
  resolveAutoCompaction,
  resolveContextBreakdown,
  type AutoCompactionPolicy,
  type ContextBreakdown,
} from "@/lib/usage/context-breakdown"
import {
  computeContextWindowUsage,
  getLatestRunModelId,
  getLatestRunProviderId,
  getLatestWindowUsage,
  resolveContextWindowUsage,
  type ContextWindowUsage,
} from "@/lib/usage/context-usage"
import { composerReadSlice, selectVisibleMessages, useChatStore } from "@/stores/chat"
import { useSessionContextSnapshot } from "@/stores/chat/session-context-store"
import { useSettingsStore } from "@/stores/settings"

export interface SessionContextWindow {
  win: ContextWindowUsage
  breakdown: ContextBreakdown
  compaction: AutoCompactionPolicy
  /** True when the runtime's turns are compacted by an external agent, not the sidecar. */
  agentOwned: boolean
  /** Assistant turns in the transcript; 0 means nothing to compact yet. */
  assistantTurns: number
  /** Ask the runtime for a fresh live snapshot. */
  refresh: () => void
}

/**
 * The built-in model and provider a conversation's window is measured
 * against, through the send path's precedence (session, then its agent, then
 * the app default; an Auto pick is measured against the app default model).
 */
export function useSessionWindowModel(session: ComposerModelSession | null | undefined): {
  modelId: string
  providerId: string
} {
  const { modelId, provider } = useComposerModel(session)
  return { modelId, providerId: provider }
}

export function useSessionContextWindow(input: {
  sessionId: string | null
  messages: readonly UIMessage[]
  modelId?: string
  providerId?: string
  overrideMaxTokens?: number
  preferOverrideMaxTokens?: boolean
  /** Selected gateway capacity (`null` = unknown capacity, matching `ContextUsageIndicator`). */
  selectedModelContextWindow?: number | null
}): SessionContextWindow {
  const {
    sessionId,
    messages,
    modelId,
    providerId,
    overrideMaxTokens,
    preferOverrideMaxTokens,
    selectedModelContextWindow,
  } = input
  const { snapshot, refresh } = useSdkContextUsage(sessionId, providerId)
  const stored = useSessionContextSnapshot(sessionId)
  const activeBranchByGroup = useChatStore((s) =>
    sessionId && typeof composerReadSlice === "function"
      ? composerReadSlice(s, sessionId).activeBranchByGroup
      : undefined
  )
  const providerSettings = useSettingsStore((s) => s.settings?.providerSettings)
  const customProviders = useSettingsStore((s) => s.settings?.customProviders)
  const catalogWindow = useMemo(
    () => resolveModelContextLength(modelId, providerId, providerSettings, customProviders),
    [modelId, providerId, providerSettings, customProviders]
  )
  const effectiveMax = overrideMaxTokens ?? catalogWindow

  return useMemo(() => {
    const list =
      typeof selectVisibleMessages === "function"
        ? selectVisibleMessages(messages as UIMessage[], activeBranchByGroup ?? {})
        : (messages as UIMessage[])
    const latestUsage = getLatestWindowUsage(list) ?? stored?.windowUsage ?? null
    const effectiveModelId = modelId || getLatestRunModelId(list) || stored?.modelId || undefined
    const effectiveUsage =
      preferOverrideMaxTokens && overrideMaxTokens && latestUsage
        ? { ...latestUsage, contextWindow: overrideMaxTokens }
        : latestUsage
    const win =
      selectedModelContextWindow !== undefined
        ? {
            ...computeContextWindowUsage(
              effectiveUsage ? { ...effectiveUsage, contextWindow: undefined } : null,
              effectiveModelId,
              selectedModelContextWindow ?? 0
            ),
            ...(selectedModelContextWindow === null ? { reported: false } : {}),
          }
        : resolveContextWindowUsage(snapshot, effectiveUsage, effectiveModelId, effectiveMax)
    const agentOwned = getLatestRunProviderId(list) === "external"
    return {
      win,
      breakdown: resolveContextBreakdown(snapshot, list, win.used, win.max),
      compaction: resolveAutoCompaction(snapshot, {
        occupancyReported: win.reported,
        agentOwned,
        builtinThreshold: effectiveUsage?.autoCompactThreshold,
      }),
      agentOwned,
      assistantTurns: list.reduce((n, m) => n + (m.role === "assistant" ? 1 : 0), 0),
      refresh,
    }
  }, [
    messages,
    activeBranchByGroup,
    stored?.windowUsage,
    stored?.modelId,
    snapshot,
    modelId,
    effectiveMax,
    overrideMaxTokens,
    preferOverrideMaxTokens,
    selectedModelContextWindow,
    refresh,
  ])
}
