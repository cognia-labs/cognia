"use client"

import { useShallow } from "zustand/react/shallow"

import type { CredentialSettings } from "@/lib/ai/routing/provider-credential"
import { useSettingsStore } from "@/stores/settings"
import type { AppSettings } from "@cognia/agent-config-types"

/** Whether the saved settings have been read. Until then nothing "needs setup". */
export function useSettingsLoaded(): boolean {
  return useSettingsStore((state) => Boolean(state.settings))
}

/** The providers this device has set up, for everything that lists their models. */
export function useProviderModelSources(): Pick<
  AppSettings,
  "providerSettings" | "customProviders"
> {
  return useSettingsStore(
    useShallow(({ settings }) => ({
      providerSettings: settings?.providerSettings,
      customProviders: settings?.customProviders,
    }))
  )
}

/** The settings a provider signs in with. */
export function useCredentialSettings(): CredentialSettings {
  return useSettingsStore(
    useShallow(({ settings }) => ({
      providerSettings: settings?.providerSettings,
      customProviders: settings?.customProviders,
      defaultProvider: settings?.defaultProvider,
      defaultAccountIds: settings?.defaultAccountIds,
      activeProviderId: settings?.activeProviderId,
      apiKey: settings?.apiKey,
      apiBaseUrl: settings?.apiBaseUrl,
    }))
  )
}

export type ModelSelectionSettings = Pick<
  AppSettings,
  | "defaultModel"
  | "defaultProvider"
  | "autoRouting"
  | "modelMappings"
  | "claudeCodeRuntime"
  | "providerSettings"
  | "customProviders"
>

/** The settings that decide which model a turn starts on and what routing may pick. */
export function useModelSelectionSettings(): ModelSelectionSettings {
  return useSettingsStore(
    useShallow(({ settings }) => ({
      defaultModel: settings?.defaultModel,
      defaultProvider: settings?.defaultProvider,
      autoRouting: settings?.autoRouting,
      modelMappings: settings?.modelMappings,
      claudeCodeRuntime: settings?.claudeCodeRuntime,
      providerSettings: settings?.providerSettings,
      customProviders: settings?.customProviders,
    }))
  )
}
