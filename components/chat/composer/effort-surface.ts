"use client"

/**
 * The composer's React binding over the app-level effort surface.
 *
 * Every decision (the runtime lane, the provider/model fallback chain, the
 * `modelSupportsEffort` gate, the hidden-tier narrowing) moved to
 * `@/lib/ai/effort-surface` so a non-React caller, notably a plugin rendering
 * its own dial, composes the SAME answer instead of re-deriving it. This file
 * keeps the hook and re-exports the rest, so existing importers are unchanged.
 */

import { useSettingsStore } from "@/stores/settings"
import { useRuntimeRefForSession } from "@/stores/agent/agent-runtime-store"
import {
  useComposerCharacterId,
  useNewChatDraftModelFields,
} from "@/stores/chat/new-chat-draft-store"
import { useExternalAgentModels } from "@/hooks/agent/use-external-agent-models"
import { useExternalAgentActiveModel } from "@/hooks/agent/use-external-agent-active-model"
import { resolveEffortSurface, type EffortSurface } from "@/lib/ai/effort-surface"
import { resolveEffectiveBuiltInModelSelection } from "@/lib/ai/app-default-model"
import { resolveModelMeta } from "@/lib/ai/model-options"
import { useOptionalCharacter } from "@/lib/data-hooks/context"
import type { ChatSession } from "@cognia/agent-config-types"

export { FALLBACK_MODEL, FALLBACK_PROVIDER, resolveEffortSurface } from "@/lib/ai/effort-surface"
export type { EffortSurface, EffortSurfaceInput } from "@/lib/ai/effort-surface"
export { effortSurfaceForSession, subscribeEffortSurface } from "@/lib/ai/effort-surface-session"

/**
 * Store-reading wrapper over {@link resolveEffortSurface}. Every subscription is
 * a scalar selector so the composer re-renders on a model/runtime change and
 * nothing else, except `hiddenEffortTiers`, which is an array and would break
 * referential equality on every settings write if selected directly, so it is
 * read off the settings object the component already subscribes to.
 */
export function useEffortSurface(session: ChatSession | null): EffortSurface {
  // The conversation's character, or the welcome draft's (ADR-0270 §7).
  const character = useOptionalCharacter(useComposerCharacterId(session))
  const defaultModel = useSettingsStore((s) => s.settings?.defaultModel)
  const defaultProvider = useSettingsStore((s) => s.settings?.defaultProvider)
  const autoRouting = useSettingsStore((s) => s.settings?.autoRouting)
  const providerSettings = useSettingsStore((s) => s.settings?.providerSettings)
  const customProviders = useSettingsStore((s) => s.settings?.customProviders)
  const hiddenTiers = useSettingsStore((s) => s.settings?.composerBehavior?.hiddenEffortTiers)
  // The lane belongs to THIS session, so a runtime chosen in another
  // conversation must not decide whether this one shows a thinking dial. With
  // no conversation it is the welcome's lane (its draft's pick included).
  const runtimeRef = useRuntimeRefForSession(session?.id)
  const draftModel = useNewChatDraftModelFields()
  const agentModels = useExternalAgentModels(session?.id)
  const agentThinking = agentModels.thinking
  const activeAgentModel = useExternalAgentActiveModel(
    agentModels.agentId,
    session,
    agentModels.surface
  )
  const builtIn = resolveEffectiveBuiltInModelSelection({
    session: session ?? draftModel,
    character,
    appSettings: { defaultModel, defaultProvider, autoRouting },
  })
  const cogniaReasoning = activeAgentModel.cognia
    ? resolveModelMeta(
        activeAgentModel.cognia.providerId,
        activeAgentModel.cognia.modelId,
        providerSettings,
        customProviders
      ).supportsReasoning
    : undefined

  return resolveEffortSurface({
    external: runtimeRef.kind !== "builtin",
    sessionModel: builtIn.autoRequested ? "auto" : (builtIn.sessionModel ?? character?.model),
    sessionProvider: builtIn.sessionProviderOverride ?? character?.providerId,
    defaultModel: builtIn.appDefault.model,
    defaultProvider: builtIn.appDefault.provider,
    hiddenTiers,
    externalLevels: activeAgentModel.cognia ? [] : agentThinking.levels,
    externalModelReasoning: activeAgentModel.cognia
      ? cogniaReasoning
      : activeAgentModel.model?.capabilities?.reasoning,
  })
}
