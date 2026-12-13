// The Anthropic credentials of an active CC Switch relay, as the send path
// reads them from the settings.
//
// The ccswitch module writes the relay into the flat settings when the person
// switches to it (`activeProviderId` `ccswitch:claude:<id>` or
// `ccswitch:claude-desktop:<id>`, with its `apiKey`, `apiBaseUrl` and the
// Anthropic provider's custom headers). The model picker, the credential
// badge and the per-turn account environment all read that state back, so the
// reading lives here, beside the other credential readers, instead of in the
// module that writes it (ADR-0250 §14).

import type { AppSettings } from "@cognia/agent-config-types"

/** Per-turn credentials survive a sidecar restart and override inherited OAuth. */
export function ccswitchApiKeyEnv(
  settings:
    | Pick<AppSettings, "activeProviderId" | "apiKey" | "apiBaseUrl" | "providerSettings">
    | null
    | undefined
): Record<string, string> | null {
  if (
    !/^ccswitch:claude(?:-desktop)?:/.test(settings?.activeProviderId ?? "") ||
    !settings?.apiKey?.trim()
  )
    return null
  return {
    ANTHROPIC_API_KEY: settings.apiKey.trim(),
    ANTHROPIC_BASE_URL: settings.apiBaseUrl?.trim() || "",
    ANTHROPIC_CUSTOM_HEADERS: Object.entries(
      settings.providerSettings?.anthropic?.customHeaders ?? {}
    )
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n"),
  }
}
