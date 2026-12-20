import type { ChatSession } from "@cognia/agent-config-types"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { useSettingsStore } from "@/stores/settings/settings-store"

/** Only the direct model is shared. Each caller owns its cost and fallback policy. */
export function buildComposerUtilityClient(
  session: ChatSession | null | undefined,
  featureId: "composer-enhance" | "composer-dictation"
) {
  const appSettings = useSettingsStore.getState().settings
  const override = appSettings?.composerAssistance?.model
  const client = buildUtilityLlmClient({
    session: session ?? null,
    appSettings,
    override,
    featureId,
  })
  return { client, override }
}
