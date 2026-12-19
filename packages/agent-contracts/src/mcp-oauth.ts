/** Use the same scope set for the credential partition, CLI probes and both OAuth flows. */
export function mcpOAuthScopes(config: Record<string, unknown> = {}): string[] {
  const raw = config.scopes ?? config.scope
  const values = Array.isArray(raw) ? raw : [raw]
  const scopes = values.flatMap((value) => (typeof value === "string" ? value.split(/\s+/) : []))
  return [...new Set(scopes.filter(Boolean))].sort()
}

/** The SDK prefers a challenge or resource metadata over clientMetadata.scope. */
export function mcpConsentUrl(url: URL, scope?: string): URL {
  if (!scope) return url
  const consent = new URL(url)
  consent.searchParams.set("scope", scope)
  return consent
}

export function matchesMcpGrant(granted: string | undefined, requested?: string): boolean {
  if (!requested) return true
  if (typeof granted !== "string" || !granted.trim()) return false
  const allowed = new Set(requested.split(/\s+/))
  return granted
    .trim()
    .split(/\s+/)
    .every((s) => allowed.has(s))
}

/** OAuth permits omitting scope on an unchanged grant. Record it on new grants only. */
export function checkedMcpGrant<T extends { scope?: string }>(tokens: T, scope?: string): T {
  if (!scope) return tokens
  if (tokens.scope === undefined) return { ...tokens, scope }
  if (!matchesMcpGrant(tokens.scope, scope))
    throw new Error("MCP OAuth grant exceeds configured scope")
  return tokens
}

type RemoteFetch = (input: string | Request | URL, init?: RequestInit) => Promise<Response>

/**
 * Both MCP clients also put the discovered scope in dynamic registration.
 * Only rewrite the SDK's registration document for our own callback. Leave
 * JSON-RPC, token exchange and discovery on the original guarded fetch.
 */
export function withMcpRegistrationScope(
  fetchRequest: RemoteFetch,
  provider: unknown
): RemoteFetch {
  const client = provider as
    { clientMetadata?: { scope?: string }; redirectUrl?: string | URL } | undefined
  const scope = client?.clientMetadata?.scope
  const redirect = client?.redirectUrl?.toString()
  if (!scope || !redirect) return fetchRequest
  return (input, init) => {
    const body = init?.body
    if (init?.method === "POST" && typeof body === "string" && body.includes('"redirect_uris"')) {
      let registration: Record<string, unknown>
      try {
        registration = JSON.parse(body)
      } catch {
        return fetchRequest(input, init)
      }
      if (
        registration &&
        typeof registration === "object" &&
        !Array.isArray(registration) &&
        !Object.hasOwn(registration, "jsonrpc") &&
        Array.isArray(registration.redirect_uris) &&
        Array.isArray(registration.grant_types) &&
        Array.isArray(registration.response_types) &&
        registration.redirect_uris?.length === 1 &&
        registration.redirect_uris[0] === redirect &&
        registration.grant_types?.includes("authorization_code") &&
        registration.response_types?.includes("code") &&
        registration.scope !== scope
      ) {
        return fetchRequest(input, { ...init, body: JSON.stringify({ ...registration, scope }) })
      }
    }
    return fetchRequest(input, init)
  }
}

/**
 * Leading marker the sidecar puts on an MCP failure that was the server
 * refusing our credential: an HTTP 401, or the SDK's `UnauthorizedError`.
 *
 * A feature-call error reaches the Host as message text only, so the HTTP
 * status is gone by then. Matching words such as "unauthorized" in that text
 * would also match a tool's own JSON-RPC error ("Unauthorized: repo scope
 * missing") and make the Host refresh the token and run the tool again. The
 * marker is written only by the sidecar, at the very start of the message,
 * where server-authored text never lands.
 */
export const MCP_UNAUTHORIZED_MARKER = "[mcp-http-401]"

/** Prefix `message` with {@link MCP_UNAUTHORIZED_MARKER} (idempotent). */
export function markMcpUnauthorized(message: string): string {
  return isMarkedMcpUnauthorized(message) ? message : `${MCP_UNAUTHORIZED_MARKER} ${message}`
}

/** Whether `message` starts with {@link MCP_UNAUTHORIZED_MARKER}. */
export function isMarkedMcpUnauthorized(message: string): boolean {
  return message.startsWith(MCP_UNAUTHORIZED_MARKER)
}
