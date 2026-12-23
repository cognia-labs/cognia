/**
 * What MCP servers keep outside the database, by name: keyring secret
 * references and OAuth token keys. Names only, never values, so a cleanup that
 * could not finish can record what is left and try again after the rows that
 * described it are gone.
 */

import type { McpServer } from "@cognia/agent-config-types"
import { isTauri } from "@/lib/platform/detect"
import { createMcpCredentialStore, ownMcpSecretRefs } from "./credentials"
import { clearMcpOAuthKey, mcpOAuthCredentialKeys } from "./oauth-tauri"

export interface McpStoredCredentials {
  secretRefs: string[]
  oauthKeys: string[]
}

export function hasMcpStoredCredentials(credentials: McpStoredCredentials): boolean {
  return credentials.secretRefs.length > 0 || credentials.oauthKeys.length > 0
}

export function mergeMcpStoredCredentials(
  ...all: readonly McpStoredCredentials[]
): McpStoredCredentials {
  return {
    secretRefs: [...new Set(all.flatMap((entry) => entry.secretRefs))],
    oauthKeys: [...new Set(all.flatMap((entry) => entry.oauthKeys))],
  }
}

/** `credentials` without the ones in `kept`. */
export function withoutMcpStoredCredentials(
  credentials: McpStoredCredentials,
  kept: McpStoredCredentials
): McpStoredCredentials {
  return {
    secretRefs: credentials.secretRefs.filter((ref) => !kept.secretRefs.includes(ref)),
    oauthKeys: credentials.oauthKeys.filter((key) => !kept.oauthKeys.includes(key)),
  }
}

async function oauthKeysOf(server: McpServer): Promise<string[]> {
  // Only the desktop shell keeps OAuth tokens.
  if (!isTauri() || server.transport === "stdio") return []
  try {
    return await mcpOAuthCredentialKeys(server.id, server.name, {
      transport: server.transport,
      config: server.config as Record<string, unknown>,
    })
  } catch {
    // No endpoint OAuth accepts, so no token was ever stored under its partition.
    return [...new Set([server.id, server.name])]
  }
}

export async function listMcpStoredCredentials(
  servers: readonly McpServer[]
): Promise<McpStoredCredentials> {
  const credentials: McpStoredCredentials[] = []
  for (const server of servers) {
    if (!server?.config || typeof server.config !== "object") continue
    credentials.push({
      secretRefs: ownMcpSecretRefs(server),
      oauthKeys: await oauthKeysOf(server),
    })
  }
  return mergeMcpStoredCredentials(...credentials)
}

/**
 * Erase stored credentials and return the ones that could not be removed.
 * `accountId` pins the Web store to the account the names were read from.
 */
export async function eraseMcpStoredCredentials(
  credentials: McpStoredCredentials,
  accountId: string
): Promise<McpStoredCredentials> {
  const store = createMcpCredentialStore(accountId)
  const failed = async (names: readonly string[], erase: (name: string) => Promise<unknown>) => {
    const results = await Promise.allSettled(names.map((name) => erase(name)))
    return names.filter((_, index) => results[index]!.status === "rejected")
  }
  return {
    secretRefs: await failed(credentials.secretRefs, (ref) => store.delete(ref)),
    oauthKeys: await failed(credentials.oauthKeys, clearMcpOAuthKey),
  }
}
