/**
 * Lazy loader and builder for remote MCP OAuth transports (Streamable HTTP and SSE).
 */

import { withMcpRegistrationScope } from "@cognia/agent-contracts/mcp-oauth"
import { validateRemoteUrl } from "../../platform/net/egress-guard.ts"
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js"
import type { OAuthSdk, RemoteServer, OAuthTransport, TransportOptions } from "./types.ts"

/** Lazily load the SDK client + remote transports. */
export async function loadSdk(): Promise<OAuthSdk> {
  const [{ Client }, { StreamableHTTPClientTransport }, { SSEClientTransport }] = await Promise.all(
    [
      import("@modelcontextprotocol/sdk/client/index.js"),
      import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
      import("@modelcontextprotocol/sdk/client/sse.js"),
    ]
  )
  return { Client, StreamableHTTPClientTransport, SSEClientTransport }
}

/** Instantiate a remote MCP OAuth transport (Streamable HTTP or SSE) for the given server. */
export function buildTransport(
  sdk: OAuthSdk,
  server: RemoteServer,
  authProvider: OAuthClientProvider | undefined,
  guardedFetch: TransportOptions["fetch"]
): OAuthTransport {
  const allowPrivateNetwork = server.config?.allowPrivateNetwork === true
  const url = validateRemoteUrl(
    server.config?.url,
    allowPrivateNetwork,
    server.config?.trustedOrigin
  )
  const rawHeaders =
    server.config?.headers && typeof server.config.headers === "object"
      ? server.config.headers
      : undefined
  // Strip any static Authorization header when an OAuth provider owns auth;
  // `@modelcontextprotocol/sdk` merges `requestInit.headers` after Bearer.
  const headers = rawHeaders
    ? Object.fromEntries(
        Object.entries(rawHeaders).filter(
          ([key]) => !(authProvider && key.toLowerCase() === "authorization")
        )
      )
    : undefined
  const hasHeaders = Boolean(headers && Object.keys(headers).length > 0)
  const opts: TransportOptions = {
    fetch: withMcpRegistrationScope(guardedFetch, authProvider),
    requestInit: { ...(hasHeaders ? { headers } : {}), redirect: "error" },
  }
  if (authProvider) opts.authProvider = authProvider
  const Ctor =
    server.transport === "sse" ? sdk.SSEClientTransport : sdk.StreamableHTTPClientTransport
  return new Ctor(url, Object.keys(opts).length ? opts : undefined)
}

/** Return true when an MCP transport error indicates an HTTP 401/unauthorized response. */
export function isUnauthorized(err: unknown) {
  const error = err && typeof err === "object" ? (err as Record<string, unknown>) : undefined
  const name = err && typeof err === "object" ? String(error?.name ?? "") : ""
  return name === "UnauthorizedError" || /unauthor/i.test(String(error?.message ?? ""))
}
