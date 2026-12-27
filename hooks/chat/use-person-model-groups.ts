"use client"

import { useMemo } from "react"
import { useTranslations } from "next-intl"

import type { ModelProviderGroup } from "@/components/shared/model-select-rows"
import { getProviderDisplayName } from "@/lib/ai/icons"
import { resolveModelDisplayName } from "@/lib/ai/model-options"
import { personServedModels } from "@/lib/chat/person-agent-choice"
import type { PersonAgentsManifest } from "@/lib/platform/host-feature-manifest"
import type { ChatSession } from "@cognia/agent-config-types"

/**
 * The models an org member on a shared Host may pick in `session`, as picker
 * groups; null when `agents` is null (not a member's client).
 *
 * A member's turns run on what the org serves, never on this device's own
 * providers, so these replace the configured providers: the org's models for
 * the conversation's agent, or for tool-less chat every model the org holds a
 * key for. Auto routing goes with the providers, because it picks among them.
 */
export function usePersonModelGroups(
  agents: PersonAgentsManifest | null,
  session: ChatSession | null | undefined
): ModelProviderGroup[] | null {
  const t = useTranslations("chat.composer.modelPicker")
  return useMemo(() => {
    if (!agents) return null
    const section = { id: "person-models", label: t("memberSection") }
    // The one resolver: the name the org's deployment gives a model, else this
    // app's own catalog name for it, else its id.
    return personServedModels(agents, session ?? {}).map(({ provider, models, names }) => ({
      providerId: provider,
      providerName: getProviderDisplayName(provider),
      section,
      models: models.map((id) => ({
        id,
        name: resolveModelDisplayName(provider, id, undefined, undefined, { [provider]: names }),
      })),
    }))
  }, [agents, session, t])
}
