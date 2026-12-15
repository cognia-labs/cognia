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

import { useSdkContextUsage } from "@/hooks/chat/use-sdk-context-usage"
import {
  resolveEffectiveBuiltInModelSelection,
  type EffectiveBuiltInModelSelectionInput,
} from "@/lib/ai/app-default-model"
import { resolveModelContextLength } from "@/lib/ai/model-options"
import { ANTHROPIC_DEFAULT_MODEL } from "@/lib/ai/provider-default-model"
import {
  resolveAutoCompaction,
  resolveContextBreakdown,
  type AutoCompactionPolicy,
  type ContextBreakdown,
} from "@/lib/usage/context-breakdown"
import {
  getLatestRunProviderId,
  getLatestUsage,
  resolveContextWindowUsage,
  type ContextWindowUsage,
} from "@/lib/usage/context-usage"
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
export function useSessionWindowModel(
  session: EffectiveBuiltInModelSelectionInput["session"],
  character: EffectiveBuiltInModelSelectionInput["character"]
): { modelId: string; providerId: string } {
  const defaultModel = useSettingsStore((s) => s.settings?.defaultModel)
  const defaultProvider = useSettingsStore((s) => s.settings?.defaultProvider)
  const autoRouting = useSettingsStore((s) => s.settings?.autoRouting)
  const builtIn = resolveEffectiveBuiltInModelSelection({
    session,
    character,
    appSettings: { defaultModel, defaultProvider, autoRouting },
  })
  return {
    modelId: builtIn.autoRequested
      ? (builtIn.appDefault.model ?? ANTHROPIC_DEFAULT_MODEL)
      : (builtIn.model ?? ANTHROPIC_DEFAULT_MODEL),
    providerId: builtIn.provider,
  }
}

export function useSessionContextWindow(input: {
  sessionId: string | null
  messages: readonly UIMessage[]
  modelId?: string
  providerId?: string
  overrideMaxTokens?: number
  preferOverrideMaxTokens?: boolean
}): SessionContextWindow {
  const { sessionId, messages, modelId, providerId, overrideMaxTokens, preferOverrideMaxTokens } =
    input
  const { snapshot, refresh } = useSdkContextUsage(sessionId, providerId)
  const providerSettings = useSettingsStore((s) => s.settings?.providerSettings)
  const customProviders = useSettingsStore((s) => s.settings?.customProviders)
  const catalogWindow = useMemo(
    () => resolveModelContextLength(modelId, providerId, providerSettings, customProviders),
    [modelId, providerId, providerSettings, customProviders]
  )
  const effectiveMax = overrideMaxTokens ?? catalogWindow

  return useMemo(() => {
    const list = messages as UIMessage[]
    const latestUsage = getLatestUsage(list)
    const effectiveUsage =
      preferOverrideMaxTokens && overrideMaxTokens && latestUsage
        ? { ...latestUsage, contextWindow: overrideMaxTokens }
        : latestUsage
    const win = resolveContextWindowUsage(snapshot, effectiveUsage, modelId, effectiveMax)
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
    snapshot,
    modelId,
    effectiveMax,
    overrideMaxTokens,
    preferOverrideMaxTokens,
    refresh,
  ])
}
