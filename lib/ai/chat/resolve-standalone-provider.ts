// Resolve the provider for the standalone (BYOK) chat path from local settings.
//
// Shared by the credential probe (`use-credential-status`) and the standalone
// chat engine so the "which provider + key do we use on the phone?" decision
// lives in exactly one place. Reuses the same `createProviderSettingsSnapshot` +
// `resolveFeatureProvider` pipeline the sidecar build-options path uses — the
// settings store is the single source of truth for BYOK keys on mobile.

import {
  createProviderSettingsSnapshot,
  resolveFeatureProvider,
  type ProviderResolution,
  type ProviderSettingsEntry,
  type RichCustomProviderEntry,
} from "@/lib/ai/provider-consumption"
import type { AppSettings, SendOptions } from "@cognia/agent-config-types"
import { SIWC_PROTOCOL } from "../../../sidecar/src/providers/siwc-fetch"

type ProviderSettingsSlice = Pick<
  AppSettings,
  "defaultProvider" | "providerSettings" | "customProviders"
>

/**
 * Resolve the best provider for standalone chat from the app settings. Prefers
 * the configured default provider, otherwise the first eligible one. Returns a
 * `ProviderResolution` — `.kind === "resolved"` means a usable provider+key
 * exists; `"unresolved"` carries a `nextAction` hint for the UI.
 */
export function resolveStandaloneProvider(
  settings: ProviderSettingsSlice | null | undefined,
  providerId?: string,
  account?: SendOptions["providerCredentials"]
): ProviderResolution {
  const snapshot = createProviderSettingsSnapshot({
    defaultProvider: settings?.defaultProvider,
    providerSettings: settings?.providerSettings as
      Record<string, ProviderSettingsEntry> | undefined,
    customProviders: settings?.customProviders as RichCustomProviderEntry[] | undefined,
  })
  // Validate the actual attempt, even if the only credential was selected
  // upstream. Never fill an absent endpoint/header from another account or
  // from a same-id custom provider's shadow configuration.
  if (providerId && account) {
    const prior = snapshot.providers[providerId]
    const transport = {
      apiKey: account.apiKey,
      baseURL: account.baseURL,
      customHeaders: account.headers,
      apiFlavor: account.apiFlavor,
    }
    snapshot.providers[providerId] = {
      enabled: prior?.enabled,
      defaultModel: prior?.defaultModel,
      apiProtocol: account.protocol ?? prior?.apiProtocol,
      ...transport,
      ...(account.bedrockAuthMode
        ? { bedrock: { ...account, authMode: account.bedrockAuthMode } }
        : {}),
    }
    const custom = snapshot.customProviders.find((entry) => entry.id === providerId)
    if (custom) Object.assign(custom, transport, { protocol: account.protocol ?? custom.protocol })
  }
  return resolveFeatureProvider(
    {
      featureId: "standalone-chat",
      routeProfile: "general-text",
      selectionMode: providerId || snapshot.defaultProvider ? "explicit-provider" : "any",
      providerId: providerId || snapshot.defaultProvider,
      fallbackMode: providerId ? "none" : "first-eligible",
      acceptsProvider: (candidate) =>
        (account?.protocol ?? candidate.protocol) !== SIWC_PROTOCOL &&
        candidate.bedrock?.authMode !== "default-chain",
    },
    snapshot
  )
}
