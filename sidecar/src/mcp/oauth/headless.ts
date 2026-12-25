/**
 * Two-step headless MCP OAuth flow (`prepareHeadlessFlow` / `completeHeadlessFlow`)
 * for environments where the browser redirect is handled out-of-band.
 */

import { mcpOAuthScopes } from "@cognia/agent-contracts/mcp-oauth"
import { createEgressGuard, validateRemoteUrl } from "../../platform/net/egress-guard.ts"
import { buildProvider } from "./provider.ts"
import { buildTransport, isUnauthorized, loadSdk } from "./transport.ts"
import {
  msg,
  type AuthState,
  type HeadlessInput,
  type FlowDeps,
  type FlowResult,
  type OAuthClient,
  type HeadlessStageContext,
} from "./types.ts"

/** Start a headless MCP OAuth flow and return the authorization URL and pending stage context. */
export async function prepareHeadlessFlow(
  { server, entry, redirectUrl, state: csrf }: HeadlessInput,
  deps: FlowDeps = {}
): Promise<FlowResult> {
  if (!/^[0-9a-f]{64}$/i.test(String(csrf ?? ""))) {
    return {
      result: { ok: false, status: "error", message: "invalid 256-bit OAuth state" },
      entry: entry ?? {},
    }
  }
  return runHeadlessStage(
    { server, entry, redirectUrl, csrf },
    deps,
    async ({ client, transport, authState, getAuthorizationUrl }) => {
      try {
        await client.connect(transport)
        return {
          result: { ok: true, status: "authorized", message: "already authorized" },
          entry: authState,
        }
      } catch (err) {
        if (!isUnauthorized(err)) {
          return {
            result: { ok: false, status: "error", message: `connect failed: ${msg(err)}` },
            entry: authState,
          }
        }
        const authorizationUrl = getAuthorizationUrl()
        if (!authorizationUrl) {
          return {
            result: {
              ok: false,
              status: "error",
              message: "authorization server returned no authorization URL",
            },
            entry: authState,
          }
        }
        return {
          result: { ok: true, status: "pending", message: "authorization required" },
          authorizationUrl,
          entry: authState,
        }
      }
    }
  )
}

/** Exchange the authorization callback code to complete a prepared headless MCP OAuth flow. */
export async function completeHeadlessFlow(
  { server, entry, redirectUrl, state: csrf, code }: HeadlessInput,
  deps: FlowDeps = {}
): Promise<FlowResult> {
  if (typeof code !== "string" || code.length === 0 || code.length > 8192) {
    return {
      result: { ok: false, status: "error", message: "invalid authorization code" },
      entry: entry ?? {},
    }
  }
  return runHeadlessStage(
    { server, entry, redirectUrl, csrf },
    deps,
    async ({ client, transport, authState }) => {
      if (typeof transport.finishAuth !== "function") {
        return {
          result: { ok: false, status: "error", message: "transport has no finishAuth" },
          entry: authState,
        }
      }
      try {
        await transport.finishAuth(code)
        await client.connect(transport)
        return {
          result: { ok: true, status: "authorized", message: "authorized" },
          entry: authState,
        }
      } catch (err) {
        return {
          result: { ok: false, status: "error", message: `token exchange: ${msg(err)}` },
          entry: authState,
        }
      }
    }
  )
}

/**
 * Whether the stored client registration covers this callback address. A
 * sign-in from another device comes back somewhere else, and a server that
 * compares the address exactly refuses the old registration. A registration
 * without addresses was not made here, so it is kept.
 */
function registeredFor(client: AuthState["clientInformation"], redirectUrl?: string): boolean {
  const registered = (client as { redirect_uris?: unknown } | undefined)?.redirect_uris
  return !Array.isArray(registered) || registered.includes(redirectUrl)
}

const REVOKE_TIMEOUT_MS = 5_000

/**
 * Tell the server that the token is no longer used (RFC 7009), when it said how.
 * The token is deleted here either way, so a failure is only reported.
 */
export async function revokeHeadlessGrant(
  { server, entry }: Pick<HeadlessInput, "server" | "entry">,
  deps: FlowDeps = {}
): Promise<FlowResult> {
  const answer = (ok: boolean, message: string): FlowResult => ({
    result: { ok, status: ok ? "authorized" : "error", message },
    entry: undefined,
  })
  const metadata = (
    entry?.discoveryState as
      { authorizationServerMetadata?: { revocation_endpoint?: unknown } } | undefined
  )?.authorizationServerMetadata
  const token = entry?.tokens?.refresh_token ?? entry?.tokens?.access_token
  if (typeof metadata?.revocation_endpoint !== "string" || !token) {
    return answer(false, "nothing to revoke")
  }
  const allowPrivateNetwork = server?.config?.allowPrivateNetwork === true
  const trustedOrigin = server?.config?.trustedOrigin
  const egress = (deps.createEgressGuard ?? createEgressGuard)({
    allowPrivateNetwork,
    ...(trustedOrigin ? { trustedOrigin } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  })
  try {
    const response = await egress.fetch(metadata.revocation_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token,
        ...(entry?.clientInformation?.client_id
          ? { client_id: entry.clientInformation.client_id }
          : {}),
      }).toString(),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    })
    return answer(response.ok, response.ok ? "revoked" : `revocation: HTTP ${response.status}`)
  } catch (err) {
    return answer(false, `revocation: ${msg(err)}`)
  } finally {
    await egress.close().catch(() => undefined)
  }
}

async function runHeadlessStage(
  input: Omit<HeadlessInput, "state"> & { csrf?: string },
  deps: FlowDeps,
  stage: (context: HeadlessStageContext) => Promise<FlowResult>
): Promise<FlowResult> {
  const { server, redirectUrl, csrf } = input
  const authState = { ...(input.entry ?? {}) }
  if (!registeredFor(authState.clientInformation, redirectUrl)) {
    authState.clientInformation = undefined
  }
  if (server?.transport === "stdio") {
    return {
      result: { ok: false, status: "unsupported", message: "OAuth applies to sse/http only" },
      entry: authState,
    }
  }
  let parsedRedirect
  let clientMetadataUrl: string | undefined
  let egress
  try {
    parsedRedirect = new URL(String(redirectUrl))
    if (
      parsedRedirect.protocol !== "https:" &&
      parsedRedirect.hostname !== "127.0.0.1" &&
      parsedRedirect.hostname !== "localhost"
    ) {
      throw new Error("Headless OAuth redirect requires HTTPS")
    }
    const allowPrivateNetwork = server?.config?.allowPrivateNetwork === true
    const trustedOrigin = server?.config?.trustedOrigin
    validateRemoteUrl(server?.config?.url, allowPrivateNetwork, trustedOrigin)
    if (typeof server?.config?.clientMetadataUrl === "string" && server.config.clientMetadataUrl) {
      const parsedCimd = validateRemoteUrl(server.config.clientMetadataUrl, allowPrivateNetwork)
      if (parsedCimd.protocol !== "https:" || parsedCimd.pathname === "/") {
        throw new Error("OAuth clientMetadataUrl must be an HTTPS URL with a non-root path")
      }
      clientMetadataUrl = parsedCimd.href
    }
    egress = (deps.createEgressGuard ?? createEgressGuard)({
      allowPrivateNetwork,
      ...(trustedOrigin ? { trustedOrigin } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.lookup ? { lookup: deps.lookup } : {}),
      ...(deps.AgentCtor ? { AgentCtor: deps.AgentCtor } : {}),
    })
  } catch (err) {
    return {
      result: { ok: false, status: "error", message: `egress blocked: ${msg(err)}` },
      entry: authState,
    }
  }
  let sdk
  try {
    sdk = deps.sdk ?? (await loadSdk())
  } catch (err) {
    await egress.close().catch(() => undefined)
    return {
      result: { ok: false, status: "error", message: `SDK load failed: ${msg(err)}` },
      entry: authState,
    }
  }
  let authorizationUrl: string | undefined
  let client: OAuthClient | undefined
  try {
    const allowPrivateNetwork = server?.config?.allowPrivateNetwork === true
    const provider = buildProvider(authState, {
      redirectUrl: parsedRedirect.href,
      scope: mcpOAuthScopes(server.config).join(" ") || undefined,
      state: csrf,
      ...(clientMetadataUrl ? { clientMetadataUrl } : {}),
      onRedirect: async (url) => {
        authorizationUrl = validateRemoteUrl(
          url,
          allowPrivateNetwork,
          server.config?.trustedOrigin
        ).href
      },
    })
    const transport = buildTransport(sdk, server, provider, egress.fetch)
    client = new sdk.Client({ name: "cognia-mcp-oauth", version: "1.0.0" }, { capabilities: {} })
    return await stage({
      client,
      transport,
      authState,
      getAuthorizationUrl: () => authorizationUrl,
    })
  } finally {
    await client?.close?.().catch(() => undefined)
    await egress.close().catch(() => undefined)
  }
}
