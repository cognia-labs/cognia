"use client"

/**
 * The composer's view of whether this conversation may send an original video.
 *
 * Reads the model the way `ModelPicker` labels it — the conversation's own pick,
 * then the app defaults — and the conversation facts that close the gate. It is
 * a prediction: the controller re-checks the route `resolveSendOptions` actually
 * resolves (`lib/chat/attachments/video/route-guard.ts`), so a wrong guess here
 * costs a toast and a storyboard, never a rejected request.
 */

import { useMemo } from "react"
import type { ChatSession } from "@cognia/agent-config-types"
import { ANTHROPIC_DEFAULT_MODEL } from "@/lib/ai/provider-default-model"
import { resolveEffectiveBuiltInModelSelection } from "@/lib/ai/app-default-model"
import { useOptionalCharacter } from "@/lib/data-hooks/context"
import {
  nativeVideoRouteVerdict,
  type NativeVideoVerdict,
  type VideoRouteFacts,
} from "@/lib/chat/attachments/video/delivery-gate"
import { videoRouteFacts } from "@/lib/chat/attachments/video/route-facts"
import { isStandaloneChatMode } from "@/lib/runtime/standalone-mode"
import { useRuntimeRefForSession } from "@/stores/agent/agent-runtime-store"
import {
  useComposerCharacterId,
  useNewChatDraftModelFields,
} from "@/stores/chat/new-chat-draft-store"
import { useSettingsStore } from "@/stores/settings"

export interface ComposerVideoRoute {
  facts: VideoRouteFacts
  verdict: NativeVideoVerdict
}

export function useComposerVideoRoute(session: ChatSession | null | undefined): ComposerVideoRoute {
  // The conversation's character, or the welcome draft's (ADR-0270 §7).
  const character = useOptionalCharacter(useComposerCharacterId(session))
  const defaultModel = useSettingsStore((s) => s.settings?.defaultModel)
  const defaultProvider = useSettingsStore((s) => s.settings?.defaultProvider)
  const autoRoutingSettings = useSettingsStore((s) => s.settings?.autoRouting)
  const providerSettings = useSettingsStore((s) => s.settings?.providerSettings)
  const customProviders = useSettingsStore((s) => s.settings?.customProviders)
  const runtimeRef = useRuntimeRefForSession(session?.id)
  // With no conversation, the welcome draft's model (ADR-0270 §7) stands in.
  const draftModel = useNewChatDraftModelFields()

  const builtIn = resolveEffectiveBuiltInModelSelection({
    session: session ?? draftModel,
    character,
    appSettings: { defaultModel, defaultProvider, autoRouting: autoRoutingSettings },
  })
  const autoRouting = builtIn.autoRequested
  const providerId = builtIn.provider
  const modelId = builtIn.model ?? ANTHROPIC_DEFAULT_MODEL
  const externalAgent = runtimeRef.kind !== "builtin"
  const platformBound = Boolean(session?.platformBinding)
  const teamRoom = session?.kind === "team"
  const sharedCollaboration = Boolean(session?.collaboration)

  return useMemo(() => {
    const facts = videoRouteFacts({
      providerId,
      modelId,
      providerSettings,
      customProviders,
      platformBound,
      teamRoom,
      sharedCollaboration,
      externalAgent,
      standalone: isStandaloneChatMode(),
      autoRouting,
    })
    return { facts, verdict: nativeVideoRouteVerdict(facts) }
  }, [
    autoRouting,
    customProviders,
    externalAgent,
    modelId,
    platformBound,
    providerId,
    providerSettings,
    sharedCollaboration,
    teamRoom,
  ])
}
