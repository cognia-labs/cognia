/**
 * Compatibility facade over latest Cognia Host Plugin APIs:
 *
 * - `ctx.auth.connections.list/get` with `principalKind` & `method` (added in Host
 *   after kit f8d8e81667e8; safely falls back to client-side filtering on older hosts).
 * - `ctx.ui.openExternalUrl` (added in Host after kit f8d8e81667e8; uses Tauri
 *   `open_url` / Capacitor browser / Web `window.open` with manifest scheme allowlist).
 */
import type { AuthConnectionMetadata, AuthConnectionRef, PluginContext } from "@cognia/plugin-sdk"

export type ConnectionPrincipalKind = "user" | "bot" | "service"
export type ConnectionAuthMethod =
  "oauth-pkce" | "oauth-confidential" | "client-credentials" | "device-code" | "api-key"

export interface FilteredConnectionQuery {
  providerId?: string
  service?: string
  scopes?: readonly string[]
  principalKind?: ConnectionPrincipalKind
  method?: ConnectionAuthMethod
  interactive?: boolean
}

export type ExtendedAuthConnectionMetadata = AuthConnectionMetadata & {
  method?: ConnectionAuthMethod
}

interface ExtendedConnectionsAPI {
  list(filter?: {
    providerId?: string
    service?: string
    principalKind?: ConnectionPrincipalKind
    method?: ConnectionAuthMethod
  }): Promise<ExtendedAuthConnectionMetadata[]>
  get(request: FilteredConnectionQuery): Promise<ExtendedAuthConnectionMetadata | undefined>
}

interface ExtendedUiAPI {
  openExternalUrl?: (url: string) => Promise<boolean>
}

export async function listFilteredConnections(
  ctx: Pick<PluginContext, "auth">,
  filter: {
    providerId?: string
    service?: string
    principalKind?: ConnectionPrincipalKind
    method?: ConnectionAuthMethod
  }
): Promise<ExtendedAuthConnectionMetadata[]> {
  if (!ctx.auth?.connections) return []
  const connections = ctx.auth.connections as unknown as ExtendedConnectionsAPI
  const rows = await connections.list(filter)
  // Defensive filter guarantees strict principal isolation even on pre-upgrade Hosts.
  return rows.filter((row) => {
    if (filter.principalKind && row.principalKind !== filter.principalKind) return false
    if (filter.method && row.method !== undefined && row.method !== filter.method) return false
    return true
  })
}

export async function selectFilteredConnection(
  ctx: Pick<PluginContext, "auth">,
  request: FilteredConnectionQuery
): Promise<ExtendedAuthConnectionMetadata | undefined> {
  if (!ctx.auth?.connections) return undefined
  const connections = ctx.auth.connections as unknown as ExtendedConnectionsAPI
  const selected = await connections.get(request)
  if (!selected) return undefined
  if (request.principalKind && selected.principalKind !== request.principalKind) return undefined
  if (request.method && selected.method !== undefined && selected.method !== request.method) {
    return undefined
  }
  return selected
}

export async function requestConsumerGrant(
  ctx: Pick<PluginContext, "auth">,
  ref: AuthConnectionRef,
  operations: readonly string[],
  scopes: readonly string[]
) {
  if (!ctx.auth?.connections) {
    return { granted: false as const, reason: "connection-unavailable" as const }
  }
  return ctx.auth.connections.requestGrant(ref, {
    operations: [...operations],
    scopes: [...scopes],
  })
}

export async function openValidatedExternalUrl(
  ctx: Pick<PluginContext, "ui"> | null | undefined,
  url: string
): Promise<boolean> {
  const ui = ctx?.ui as unknown as ExtendedUiAPI | undefined
  if (typeof ui?.openExternalUrl === "function") {
    return ui.openExternalUrl(url)
  }
  if (typeof window !== "undefined" && typeof window.open === "function") {
    if (!url.startsWith("https://")) return false
    window.open(url, "_blank", "noopener,noreferrer")
    return true
  }
  return false
}
