/**
 * Value-free cross-credential inventory (F8).
 *
 * Aggregates metadata from every credential storage domain without ever
 * returning secret values: local provider/search/skills keys, MCP secret
 * references, TURN relay configuration & expiry, desktop browser passwords,
 * paired remote Host secrets, and Host project-environment secrets.
 */

import type { AppSettings, McpServer } from "@cognia/agent-config-types"

import { keyIdOfSentinel } from "@/lib/credentials/turn-credentials"
import { listMcpServers } from "@/lib/db/mcp-servers"
import { getSettings } from "@/lib/db/settings"
import { redactMcpServerForExport } from "@/lib/mcp/credentials"
import { listProjectSecrets } from "@/lib/project-environment/project-secrets"
import { listHostSecrets, type HostSecretEntry } from "@/lib/remote-host/host-secrets"
import { splitSettingsSecrets } from "@/lib/settings/provider-secret-split"
import {
  getProvisionedTurnSnapshot,
  type ProvisionedTurnSnapshot,
} from "@/lib/signaling/provisioned-turn-state"
import { isTauri } from "@/lib/tauri"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

export type CredentialInventoryCategory =
  "provider" | "search" | "skills" | "mcp" | "turn" | "host" | "project" | "browser"

export type CredentialInventoryStatus = "configured" | "expired" | "attention"

export interface CredentialInventoryItem {
  id: string
  category: CredentialInventoryCategory
  /** Display name (provider id, server name, host label, etc.) — never a secret value. */
  label: string
  /** Where this credential is held (e.g. "local-secret-store", "host:<label>", "desktop-vault"). */
  holder: string
  /** Which execution target / surface consumes it. */
  targetScope: string
  status: CredentialInventoryStatus
  /** Number of keys / references / entries represented by this item. */
  count: number
  /** Optional last updated or verified timestamp (epoch ms). */
  updatedAt?: number | null
  /** Optional expiry timestamp (epoch ms) for short-lived credentials such as TURN. */
  expiresAt?: number | null
  /** Settings / device route for rotating, verifying, or revoking this credential. */
  manageHref: string
}

export interface ProjectSecretMetadata {
  name: string
  revision?: string
  setAt?: number | null
  authorizedWorkspaces?: string[]
}

export interface BuildCredentialInventoryInput {
  settings: Partial<AppSettings> | null
  mcpServers?: readonly McpServer[]
  provisionedTurn?: ProvisionedTurnSnapshot
  browserPasswordCount?: number | null
  hostSecrets?: ReadonlyArray<{
    hostId: string
    hostLabel: string
    entries: readonly HostSecretEntry[]
  }>
  projectSecrets?: readonly ProjectSecretMetadata[]
  now?: number
}

/**
 * Pure: assemble a deterministic, value-free credential inventory from
 * snapshots collected across domains. Never includes secret strings.
 */
export function buildCredentialInventory(
  input: BuildCredentialInventoryInput
): CredentialInventoryItem[] {
  const items: CredentialInventoryItem[] = []
  const now = input.now ?? Date.now()
  const settings = input.settings ?? {}
  const { secrets } = splitSettingsSecrets(settings)

  // 1. Model providers (built-in + custom + legacy top-level key)
  const providerIds = new Set<string>([
    ...Object.keys(secrets.providerSettings),
    ...Object.keys(secrets.customProviders),
  ])
  if (secrets.apiKey) providerIds.add("legacy-default")
  if (providerIds.size > 0) {
    let keyEntries = secrets.apiKey ? 1 : 0
    for (const rows of Object.values(secrets.providerSettings)) keyEntries += rows.length
    for (const rows of Object.values(secrets.customProviders)) keyEntries += rows.length
    items.push({
      id: "local-providers",
      category: "provider",
      label: [...providerIds].sort().join(", "),
      holder: "local-secret-store",
      targetScope: "active-account",
      status: "configured",
      count: keyEntries,
      manageHref: "/settings?section=ai-connections",
    })
  }

  // 2. Search providers
  const searchEntries = Object.entries(secrets.searchProviders ?? {})
  if (searchEntries.length > 0) {
    const totalKeys = searchEntries.reduce(
      (sum, [, entry]) => sum + (entry.apiKey ? 1 : 0) + (entry.apiKeys?.length ?? 0),
      0
    )
    items.push({
      id: "local-search",
      category: "search",
      label: searchEntries
        .map(([id]) => id)
        .sort()
        .join(", "),
      holder: "local-secret-store",
      targetScope: "active-account",
      status: "configured",
      count: totalKeys,
      manageHref: "/settings?section=search",
    })
  }

  // 3. Skills marketplace token
  if (secrets.skillsShToken) {
    items.push({
      id: "local-skills-token",
      category: "skills",
      label: "skills.sh",
      holder: "local-secret-store",
      targetScope: "active-account",
      status: "configured",
      count: 1,
      manageHref: "/settings?section=skills",
    })
  }

  // 4. MCP server credentials (secretRef count only)
  const mcpRefs: string[] = []
  const mcpNames: string[] = []
  for (const server of input.mcpServers ?? []) {
    const { references } = redactMcpServerForExport(server)
    if (references.length > 0) {
      mcpNames.push(server.name || server.id)
      mcpRefs.push(...references)
    }
  }
  if (mcpRefs.length > 0) {
    items.push({
      id: "local-mcp-secrets",
      category: "mcp",
      label: mcpNames.sort().join(", "),
      holder: "local-keyring",
      targetScope: "mcp-servers",
      status: "configured",
      count: mcpRefs.length,
      manageHref: "/settings?section=mcp",
    })
  }

  // 5. TURN relay credentials (static keyring sentinels + ephemeral provisioner)
  const staticTurnRefs = (settings.turnServers ?? []).filter((server) =>
    Boolean(keyIdOfSentinel(typeof server.credential === "string" ? server.credential : null))
  ).length
  const providerKind = settings.turnProvider?.kind
  const hasTurnProvider = Boolean(providerKind && providerKind !== "none")
  const provisioned = input.provisionedTurn
  if (staticTurnRefs > 0 || hasTurnProvider || (provisioned && provisioned.servers.length > 0)) {
    const expired = Boolean(
      provisioned?.expired ||
      (provisioned?.expiresAt !== null &&
        provisioned?.expiresAt !== undefined &&
        now >= provisioned.expiresAt)
    )
    const parts: string[] = []
    if (staticTurnRefs > 0) parts.push(`static:${staticTurnRefs}`)
    if (hasTurnProvider) parts.push(String(providerKind))
    items.push({
      id: "turn-relay",
      category: "turn",
      label: parts.join(", ") || "TURN",
      holder: "local-keyring",
      targetScope: "webrtc-companion",
      status: expired ? "expired" : "configured",
      count: staticTurnRefs + (hasTurnProvider ? 1 : 0),
      expiresAt: provisioned?.expiresAt ?? null,
      manageHref: "/settings?section=connectivity",
    })
  }

  // 6. Paired remote Host sealed secrets
  for (const host of input.hostSecrets ?? []) {
    if (host.entries.length === 0) continue
    const latestSetAt = host.entries.reduce<number | null>(
      (max, entry) =>
        typeof entry.setAt === "number" && (max === null || entry.setAt > max) ? entry.setAt : max,
      null
    )
    items.push({
      id: `host-secrets:${host.hostId}`,
      category: "host",
      label: host.hostLabel,
      holder: `host:${host.hostLabel}`,
      targetScope: "remote-host",
      status: "configured",
      count: host.entries.length,
      updatedAt: latestSetAt,
      manageHref: "/devices",
    })
  }

  // 7. Project-environment secrets on Host
  if ((input.projectSecrets?.length ?? 0) > 0) {
    const latestSetAt = (input.projectSecrets ?? []).reduce<number | null>(
      (max, entry) =>
        typeof entry.setAt === "number" && (max === null || entry.setAt > max) ? entry.setAt : max,
      null
    )
    const unboundCount = (input.projectSecrets ?? []).filter(
      (entry) => (entry.authorizedWorkspaces?.length ?? 0) === 0
    ).length
    items.push({
      id: "project-secrets",
      category: "project",
      label: (input.projectSecrets ?? [])
        .map((entry) => entry.name)
        .sort()
        .join(", "),
      holder: "host-project-secrets",
      targetScope: "project-workspaces",
      status: unboundCount > 0 ? "attention" : "configured",
      count: input.projectSecrets!.length,
      updatedAt: latestSetAt,
      manageHref: "/workspace?tab=environments",
    })
  }

  // 8. Desktop browser password vault
  if (typeof input.browserPasswordCount === "number" && input.browserPasswordCount > 0) {
    items.push({
      id: "browser-passwords",
      category: "browser",
      label: "browser-vault",
      holder: "device-password-vault",
      targetScope: "device-shared",
      status: "configured",
      count: input.browserPasswordCount,
      manageHref: "/settings?section=desktop",
    })
  }

  return items
}

export interface LoadCredentialInventoryOptions {
  /** Optional browser password vault lister supplied by desktop UI shells (avoids kernel -> browser coupling). */
  listBrowserPasswords?: () => Promise<readonly unknown[]>
}

/** Collect live value-free metadata across all reachable credential domains (F8). */
export async function loadCredentialInventory(
  options: LoadCredentialInventoryOptions = {}
): Promise<CredentialInventoryItem[]> {
  const [settings, mcpServers, browserPasswords, projectSecrets] = await Promise.all([
    getSettings().catch(() => null),
    listMcpServers().catch(() => [] as McpServer[]),
    isTauri() && options.listBrowserPasswords
      ? options.listBrowserPasswords().catch(() => null)
      : Promise.resolve(null),
    listProjectSecrets().catch(() => [] as ProjectSecretMetadata[]),
  ])

  const remoteHosts = useRemoteHostStore.getState?.()?.hosts ?? []
  const hostSecrets = await Promise.all(
    remoteHosts.map(async (host) => {
      try {
        const entries = await listHostSecrets(host.id)
        return { hostId: host.id, hostLabel: host.label || host.id, entries }
      } catch {
        return {
          hostId: host.id,
          hostLabel: host.label || host.id,
          entries: [] as HostSecretEntry[],
        }
      }
    })
  )

  return buildCredentialInventory({
    settings,
    mcpServers,
    provisionedTurn: getProvisionedTurnSnapshot(),
    browserPasswordCount: browserPasswords ? browserPasswords.length : null,
    hostSecrets,
    projectSecrets: Array.isArray(projectSecrets) ? projectSecrets : [],
  })
}
