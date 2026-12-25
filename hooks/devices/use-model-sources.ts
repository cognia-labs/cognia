"use client"

/** The model sources of this app, for a model service that a tool has found (ADR-0279). */

import {
  getOpenAICompatibleURL,
  isLocalProviderName,
  LOCAL_PROVIDER_NAMES,
  LOCAL_PROVIDER_URLS,
} from "@cognia/provider-types/local-provider"
import { useMemo } from "react"

import { serviceOrigin, type FoundService } from "@/lib/devices/discovery-view"
import { useSettingsStore } from "@/stores/settings"

/** What the custom provider form starts from. */
export interface ModelSourceDraft {
  customName: string
  baseURL: string
  customModels: string[]
}

export interface ModelSources {
  /** The addresses in use, as {@link serviceOrigin} gives them. */
  origins: ReadonlySet<string>
  /**
   * Switches on the engine that the service names. Resolves with a draft for
   * the form instead when Cognia has no such engine, or uses it at another
   * address already: that one is not replaced behind the user's back.
   */
  add: (service: FoundService & { address: string }) => Promise<ModelSourceDraft | null>
}

export function useModelSources(): ModelSources {
  const providerSettings = useSettingsStore((state) => state.providerSettings)
  const customProviders = useSettingsStore((state) => state.customProviders)
  const setProviderConfig = useSettingsStore((state) => state.setProviderConfig)

  const origins = useMemo(() => {
    const engines = LOCAL_PROVIDER_NAMES.filter((id) => providerSettings[id]?.enabled).map(
      (id) => providerSettings[id].baseURL?.trim() || LOCAL_PROVIDER_URLS[id]
    )
    const custom = customProviders.map(({ baseURL }) => baseURL)
    return new Set([...engines, ...custom].map(serviceOrigin).filter((origin) => origin !== null))
  }, [customProviders, providerSettings])

  return {
    origins,
    add: async ({ address, engine, models, name }) => {
      const at = serviceOrigin(address)
      if (engine && isLocalProviderName(engine)) {
        const stored = providerSettings[engine]
        const saved = stored?.baseURL?.trim()
        const usual = LOCAL_PROVIDER_URLS[engine]
        const free = !saved && !stored?.enabled
        if (free || serviceOrigin(saved || usual) === at) {
          await setProviderConfig(engine, {
            enabled: true,
            ...(saved || at === serviceOrigin(usual) ? {} : { baseURL: address }),
          })
          return null
        }
      }
      return { customName: name, baseURL: getOpenAICompatibleURL(address), customModels: models }
    },
  }
}
