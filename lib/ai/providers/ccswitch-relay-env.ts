// The Anthropic connection of an active CC Switch relay.
//
// Switching to a relay writes it into the flat settings: `activeProviderId`
// (`ccswitch:claude:<id>` or `ccswitch:claude-desktop:<id>`), `apiKey` and
// `apiBaseUrl`. Those three belong to the relay and hold nothing else. The same
// switch registers the relay as the `anthropic` row, custom headers included,
// and an edit of that row's connection ends the relay (`provider-mutations`).
// The reading lives here, beside the other credential readers, instead of in
// the module that writes it (ADR-0250 §14).

import type { AppSettings } from "@cognia/agent-config-types"
import { getActiveCredential } from "@cognia/provider-core/providers/completeness"
import type { ProviderModelSources } from "@cognia/provider-routing/provider-model-catalog"

export type RelaySettings = Pick<AppSettings, "activeProviderId" | "apiKey" | "apiBaseUrl"> &
  Pick<ProviderModelSources, "providerSettings">

/** A key with the address and headers it goes out with. No address is the vendor's own. */
export interface AnthropicConnection {
  apiKey: string
  baseURL?: string
  customHeaders?: Record<string, string>
}

/** The relay the person switched to, or null when none is active. */
export function activeCcswitchRelay(
  settings: RelaySettings | null | undefined
): AnthropicConnection | null {
  const apiKey = settings?.apiKey?.trim()
  if (!apiKey || !/^ccswitch:claude(?:-desktop)?:/.test(settings?.activeProviderId ?? "")) {
    return null
  }
  const baseURL = settings?.apiBaseUrl?.trim() || undefined
  const row = settings?.providerSettings?.anthropic
  return {
    apiKey,
    baseURL,
    customHeaders: (row?.baseURL?.trim() || undefined) === baseURL ? row?.customHeaders : undefined,
  }
}

/** Per-turn credentials survive a sidecar restart and override inherited OAuth. */
export function ccswitchApiKeyEnv(
  settings: RelaySettings | null | undefined
): Record<string, string> | null {
  const relay = activeCcswitchRelay(settings)
  if (!relay) return null
  return {
    ANTHROPIC_API_KEY: relay.apiKey,
    ANTHROPIC_BASE_URL: relay.baseURL ?? "",
    ANTHROPIC_CUSTOM_HEADERS: Object.entries(relay.customHeaders ?? {})
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n"),
  }
}

/**
 * The Anthropic connection the sidecar process starts with: an active CC Switch
 * relay, else the provider's own row. A rotating pool stands for itself with
 * its first key, or every turn would change what the process holds.
 */
export function anthropicHostConnection(settings: RelaySettings): AnthropicConnection | null {
  const relay = activeCcswitchRelay(settings)
  if (relay) return relay
  const row = settings.providerSettings?.anthropic
  const apiKey =
    row?.enabled === false
      ? ""
      : getActiveCredential({ apiKey: row?.apiKey, apiKeys: row?.apiKeys })
  if (!apiKey) return null
  return {
    apiKey,
    baseURL: row?.baseURL?.trim() || undefined,
    customHeaders: row?.customHeaders,
  }
}

/**
 * Whether the `anthropic` row got another connection after the switch, which
 * ends a relay today. Older versions let the relay go on serving chats while
 * Settings showed and tested the row.
 */
export function isCcswitchRelayReplaced(settings: RelaySettings): boolean {
  const relay = activeCcswitchRelay(settings)
  const row = settings.providerSettings?.anthropic
  const apiKey = row?.apiKey?.trim() || undefined
  const baseURL = row?.baseURL?.trim() || undefined
  if (!relay || (!apiKey && !baseURL)) return false
  return apiKey !== relay.apiKey || baseURL !== relay.baseURL
}

/** What ends the relay, or null when nothing of one is stored. */
export function withoutCcswitchRelay(
  settings: RelaySettings
): Partial<Pick<AppSettings, "activeProviderId" | "apiKey" | "apiBaseUrl">> | null {
  return settings.activeProviderId || settings.apiKey || settings.apiBaseUrl
    ? { activeProviderId: undefined, apiKey: undefined, apiBaseUrl: undefined }
    : null
}
