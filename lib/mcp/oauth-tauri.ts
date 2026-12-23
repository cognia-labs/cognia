/**
 * Renderer-side wrappers for the desktop MCP-OAuth Tauri commands. The actual
 * token storage (OS keyring) and the interactive authorization flow live in
 * Rust (`crates/cognia-companion-rpc/src/mcp_oauth/`) + a Node helper; the renderer only ever
 * calls these commands and never touches `node:fs` / loopback servers (the
 * static-export build forbids it).
 *
 * Tokens are partitioned by stable server ID, endpoint fingerprint, and pinned
 * scopes. Legacy callers can still read the former ID/name keys, but a caller
 * with a concrete endpoint never falls back because the former entry cannot
 * prove which origin issued it.
 */
import { matchesMcpGrant } from "@cognia/agent-contracts/mcp-oauth"
import {
  admitPersonalCredential,
  LOCAL_PERSON,
  PersonalCredentialRefusedError,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
import { transport } from "@/lib/tauri"
import { getBuiltinMcpRuntimeContext } from "@/lib/mcp/builtin/runtime-context"
import {
  resolveMcpOAuthCredentialPartition,
  runMcpOAuthRefreshSingleFlight,
} from "./oauth-security"

/** A server descriptor the OAuth helper needs (transport + connection config). */
export interface McpServerDescriptor {
  transport: "stdio" | "sse" | "http"
  config: Record<string, unknown>
}

/** Resolve the bundled OAuth helper script path (sidecar dir + filename). */
async function resolveHelperPath(): Promise<string> {
  const ctx = await getBuiltinMcpRuntimeContext()
  if (!ctx) throw new Error("MCP OAuth requires the desktop app")
  return `${ctx.sidecarDir}/mcp-oauth-helper.mjs`
}

/** Stored OAuth state for a server, projected for header injection / status. */
export interface McpOAuthStatus {
  hasTokens: boolean
  expiresAtMs?: number
}

export interface McpOAuthEntry {
  accessToken?: string
  expiresAtMs?: number
}

/** Auth-flow outcome mirrored from the Node helper's structured result. */
export interface McpOAuthResult {
  ok: boolean
  status: "authorized" | "denied" | "error" | "unsupported"
  message: string
}

interface NativeGrant {
  scope?: string
  expires_at_ms?: number | null
}
type NativeStatus = NativeGrant & { has_tokens: boolean }
type NativeEntry = NativeGrant & { access_token?: string | null }

function projectGrant(raw: NativeEntry | null, scopes?: string[]): McpOAuthEntry | undefined {
  if (!raw?.access_token || !matchesMcpGrant(raw.scope, scopes?.join(" "))) return undefined
  return { accessToken: raw.access_token, expiresAtMs: raw.expires_at_ms ?? undefined }
}

/** Whether the saved grant is usable under the server's current scope. */
export async function mcpOAuthStatus(
  serverId: string,
  legacyName?: string,
  server?: McpServerDescriptor
): Promise<McpOAuthStatus> {
  const partition = server ? await resolveMcpOAuthCredentialPartition(serverId, server) : undefined
  const credentialKey = partition?.credentialKey ?? serverId
  const raw = await transport.call<NativeStatus>("mcp_oauth_status", { serverName: credentialKey })
  if (!raw.has_tokens && legacyName && legacyName !== serverId && credentialKey === serverId) {
    const legacy = await transport.call<NativeStatus>("mcp_oauth_status", {
      serverName: legacyName,
    })
    return { hasTokens: legacy.has_tokens, expiresAtMs: legacy.expires_at_ms ?? undefined }
  }
  if (!matchesMcpGrant(raw.scope, partition?.scopes.join(" "))) return { hasTokens: false }
  return { hasTokens: raw.has_tokens, expiresAtMs: raw.expires_at_ms ?? undefined }
}

/** Load a server's access token (for send-time header injection). */
export async function mcpOAuthLoadEntry(
  serverId: string,
  legacyName?: string,
  server?: McpServerDescriptor,
  credentialContext?: PersonalCredentialContext
): Promise<McpOAuthEntry | undefined> {
  const admission = await admitPersonalCredential(credentialContext, {
    source: "mcp-oauth",
    person: LOCAL_PERSON,
  })
  if (!admission.ok) throw new PersonalCredentialRefusedError(admission)
  const partition = server ? await resolveMcpOAuthCredentialPartition(serverId, server) : undefined
  const credentialKey = partition?.credentialKey ?? serverId
  const raw = await transport.call<NativeEntry | null>("mcp_oauth_load_entry", {
    serverName: credentialKey,
  })
  if (
    (!raw || !raw.access_token) &&
    credentialKey === serverId &&
    legacyName &&
    legacyName !== serverId
  ) {
    return mcpOAuthLoadEntry(legacyName, undefined, undefined, credentialContext)
  }
  return projectGrant(raw, partition?.scopes)
}

/** Run a headless refresh (PKCE refresh token) and return the new entry. */
export async function mcpOAuthRefresh(
  serverId: string,
  server: McpServerDescriptor,
  credentialContext?: PersonalCredentialContext
): Promise<McpOAuthEntry | undefined> {
  const admission = await admitPersonalCredential(credentialContext, {
    source: "mcp-oauth",
    person: LOCAL_PERSON,
  })
  if (!admission.ok) throw new PersonalCredentialRefusedError(admission)
  const partition = await resolveMcpOAuthCredentialPartition(serverId, server)
  return runMcpOAuthRefreshSingleFlight(partition.credentialKey, async () => {
    const helperPath = await resolveHelperPath()
    const raw = await transport.call<NativeEntry | null>("mcp_oauth_refresh", {
      serverName: partition.credentialKey,
      server,
      helperPath,
    })
    return projectGrant(raw, partition.scopes)
  })
}

/** Drive the interactive authorization-code flow (opens the browser). */
export async function mcpOAuthAuthenticate(
  serverId: string,
  server: McpServerDescriptor
): Promise<McpOAuthResult> {
  const partition = await resolveMcpOAuthCredentialPartition(serverId, server)
  const helperPath = await resolveHelperPath()
  return transport.call<McpOAuthResult>("mcp_oauth_authenticate", {
    serverName: partition.credentialKey,
    server,
    helperPath,
  })
}

/** Every key a server's tokens may be stored under: its partition, then older ones. */
export async function mcpOAuthCredentialKeys(
  serverId: string,
  legacyName?: string,
  server?: McpServerDescriptor
): Promise<string[]> {
  const credentialKey = server
    ? (await resolveMcpOAuthCredentialPartition(serverId, server)).credentialKey
    : serverId
  return [...new Set([credentialKey, serverId, ...(legacyName ? [legacyName] : [])])]
}

export async function clearMcpOAuthKey(credentialKey: string): Promise<void> {
  await transport.call("mcp_oauth_clear", { serverName: credentialKey })
}

/** Clear a server's stored tokens (`/mcp logout` equivalent). */
export async function mcpOAuthClear(
  serverId: string,
  legacyName?: string,
  server?: McpServerDescriptor
): Promise<void> {
  for (const key of await mcpOAuthCredentialKeys(serverId, legacyName, server))
    await clearMcpOAuthKey(key)
}
