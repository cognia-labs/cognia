"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import { providerDisplayName } from "@cognia/provider-routing/provider-model-catalog"

import { useProviderModelSources } from "@/hooks/ai/use-model-settings"
import { useProviderCatalogRevision } from "@/hooks/ai/use-provider-availability"
import { resolveModelDisplayName } from "@/lib/ai/model-options"

/**
 * How a saved choice reads: "Claude Sonnet 4.5 · Anthropic", or "Default model
 * of Anthropic" for a provider alone. An alias, which has no provider, reads as
 * its own name. `name` is for a caller that knows what the model is called where
 * the catalog does not (a picker group of its own).
 */
export function useModelLabel(): (choice: {
  model?: string
  providerId?: string
  name?: string
}) => string | undefined {
  const t = useTranslations("chat.composer.modelPicker")
  const { providerSettings, customProviders } = useProviderModelSources()
  const revision = useProviderCatalogRevision()
  return useCallback(
    ({ model, providerId, name: known }) => {
      const provider =
        providerId && providerDisplayName(providerId, { providerSettings, customProviders })
      if (!model) return provider ? t("providerDefault", { provider }) : undefined
      const name =
        known ?? resolveModelDisplayName(providerId, model, providerSettings, customProviders)
      return provider ? `${name} · ${provider}` : name
    },
    // The catalog is read inside, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, providerSettings, customProviders, revision]
  )
}
