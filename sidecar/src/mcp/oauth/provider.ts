/**
 * MCP SDK `OAuthClientProvider` implementation backed by in-memory auth state and consent hooks.
 */

import { checkedMcpGrant, matchesMcpGrant, mcpConsentUrl } from "@cognia/agent-contracts/mcp-oauth"
import { randomBytes } from "node:crypto"
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js"
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js"
import type { AuthState, ProviderDeps } from "./types.ts"

/** Generate a cryptographically random OAuth CSRF state token. */
export function randomState() {
  return randomBytes(32).toString("hex")
}

/**
 * Build an in-memory `OAuthClientProvider` over a mutable `state` object
 * (seeded from the stored entry). Mirrors `cli/src/mcp/oauth-provider.ts` but
 * keeps everything in memory — Rust persists the final `state` to the keyring.
 * (Pure given its deps — the provider object is unit-tested.)
 */
export function buildProvider(state: AuthState, deps: ProviderDeps) {
  const metadata: OAuthClientProvider["clientMetadata"] = {
    client_name: deps.clientName ?? "Cognia",
    redirect_uris: [deps.redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...(deps.scope ? { scope: deps.scope } : {}),
  }
  return {
    get redirectUrl() {
      return deps.redirectUrl
    },
    ...(deps.clientMetadataUrl
      ? {
          get clientMetadataUrl() {
            return deps.clientMetadataUrl
          },
        }
      : {}),
    get clientMetadata() {
      return metadata
    },
    state() {
      return deps.state ?? ""
    },
    clientInformation() {
      return state.clientInformation
    },
    saveClientInformation(info: OAuthClientInformationMixed) {
      state.clientInformation = info
    },
    tokens() {
      return matchesMcpGrant(state.tokens?.scope, deps.scope) ? state.tokens : undefined
    },
    saveTokens(tokens: OAuthTokens) {
      state.tokens = checkedMcpGrant(tokens, deps.scope)
      state.codeVerifier = undefined
      // Stamp absolute expiry so the renderer can show / proactively act on it.
      if (tokens && typeof tokens.expires_in === "number") {
        state.expiresAtMs = Date.now() + tokens.expires_in * 1000
      }
    },
    redirectToAuthorization(url: URL) {
      return deps.onRedirect!(mcpConsentUrl(url, deps.scope))
    },
    saveCodeVerifier(verifier: string) {
      state.codeVerifier = verifier
    },
    codeVerifier() {
      if (!state.codeVerifier) throw new Error("No PKCE code verifier saved")
      return state.codeVerifier
    },
    discoveryState() {
      return state.discoveryState as Parameters<
        NonNullable<OAuthClientProvider["saveDiscoveryState"]>
      >[0]
    },
    saveDiscoveryState(
      discovery: Parameters<NonNullable<OAuthClientProvider["saveDiscoveryState"]>>[0]
    ) {
      state.discoveryState = discovery
    },
    invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
      if (scope === "all" || scope === "tokens") {
        state.tokens = undefined
        state.expiresAtMs = undefined
      }
      if (scope === "all" || scope === "client") {
        state.clientInformation = undefined
      }
      if (scope === "all" || scope === "verifier") {
        state.codeVerifier = undefined
      }
      if (scope === "all" || scope === "discovery") {
        state.discoveryState = undefined
      }
    },
  }
}
