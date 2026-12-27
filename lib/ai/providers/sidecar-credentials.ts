/**
 * Agent Host provider credentials: set or replace the Anthropic key and
 * provider env the sidecar spawns with, and report whether a key or an
 * OAuth bearer is present. Values stay in the Host; reads return booleans.
 */
import { transport } from "@/lib/tauri"

/**
 * Replace the Anthropic provider env (api key + optional base URL) atomically,
 * so a sidecar restart never sees one connection's key at another's address.
 *
 * Pass `null` for either field to clear it. Empty strings are treated as null
 * by the Rust side.
 *
 * `customHeaders` carries relay-required headers (e.g.
 * `{ "anthropic-beta": "context-1m-2025-08-07" }` for the 1M window), forwarded
 * as `ANTHROPIC_CUSTOM_HEADER_*` at sidecar spawn. Semantics on the Rust side:
 * an object, `{}` included, replaces the existing header set, so the headers of
 * one connection never stay behind for the next.
 */
export async function setProviderEnv(
  apiKey: string | null,
  baseUrl: string | null,
  customHeaders: Record<string, string>
): Promise<void> {
  await transport.call("claude_set_provider_env", {
    apiKey,
    baseUrl,
    customHeaders: Object.entries(customHeaders),
  })
}

export async function hasApiKey(): Promise<boolean> {
  return transport.call<boolean>("claude_has_api_key")
}

// `setOauthBearer` was removed in ADR-0025 — the unified subscription module
// pushes the bearer into `ApiKeyState` server-side via `subscription_set_active`.
// Renderers that previously called `setOauthBearer(token)` + `restartSidecar()`
// now call `subscription_set_active("anthropic", providerAccountId)` (see
// `lib/subscription/anthropic/sidecar-sync.ts`). The Rust-side
// `claude_set_oauth_bearer` command continues to exist for the diagnostics
// `hasOauthBearer()` read below and as a transitional surface during the
// migration window, but no renderer code calls it directly.

export async function hasOauthBearer(): Promise<boolean> {
  return transport.call<boolean>("claude_has_oauth_bearer")
}
