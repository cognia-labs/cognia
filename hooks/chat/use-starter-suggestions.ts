"use client"

/**
 * Reuse completed suggestions only for the same session, workspace, character
 * and persona. A cancelled request can restart when the welcome screen returns.
 * An empty result leaves the static starters visible.
 */

import { useEffect, useState } from "react"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { peekPendingChatPrompt } from "@/lib/chat/pending-prompt"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { buildHeadlessTurnLlmClient } from "@/lib/ai/headless-turn-llm-client"
import { suggestStarters } from "@/lib/chat/completion/suggestions"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"

export interface StarterPersona {
  name?: string
  description?: string
}

export function useStarterSuggestions(
  session: ChatSession | null | undefined,
  welcomeReady: boolean,
  persona?: StarterPersona
): string[] {
  const enabled = useSettingsStore(
    (s) => s.settings?.composerAssistance?.suggestions?.starters !== false
  )
  const [starters, setStarters] = useState<{ key: string; prompts: string[] } | null>(null)
  const promptContext = { workspaceId: session?.projectId, agentId: session?.characterId }
  const key = JSON.stringify([session?.id, promptContext, persona?.name, persona?.description])
  const ready = enabled && welcomeReady
  const current = starters?.key === key

  useEffect(() => {
    if (!ready || current || (session && peekPendingChatPrompt(session.id))) return

    const ac = new AbortController()
    void (async () => {
      const settings = useSettingsStore.getState().settings as AppSettings | undefined
      const client =
        buildUtilityLlmClient({
          session: session ?? null,
          appSettings: settings,
          override: settings?.composerAssistance?.model,
          featureId: "composer-starters",
        }) ??
        // The direct client needs an API key the renderer can see, which a
        // Claude subscription never exposes — so on the app's primary auth mode
        // this feature was silently inert. One headless turn runs where the
        // credentials live, and works for every external agent too. Opt-in:
        // see `suggestions.agentFallback` for why it is not the default.
        (settings?.composerAssistance?.suggestions?.agentFallback === true
          ? buildHeadlessTurnLlmClient({
              session: session ?? null,
              override: settings?.composerAssistance?.model,
              label: "Starter suggestions",
            })
          : null)
      if (!client) return
      const result = await suggestStarters(
        { characterName: persona?.name, characterDescription: persona?.description },
        {
          client,
          signal: ac.signal,
          promptContext,
        }
      )
      if (!ac.signal.aborted) setStarters({ key, prompts: result })
    })()

    return () => ac.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, current, key])

  return ready && current ? starters.prompts : []
}
