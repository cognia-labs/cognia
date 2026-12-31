/**
 * Dexie persistence and runtime projection for MCP server configurations.
 *
 * Manages CRUD operations, trust review state, secret externalization, workspace
 * capability overlays, remote egress validation, and wire-config server maps.
 */

import type { McpServerWireConfig } from "@cognia/agent-config-types/claude-agent-sdk-options"
import type {
  AgentId,
  McpServer,
  McpServerConfig,
  McpServerOrigin,
  McpServerTrust,
  McpTransport,
} from "@cognia/agent-config-types"
import { CLAUDE_CODE_AGENT } from "@/lib/mcp/config-adapters/claude-code"
import { MCP_AGENT_ADAPTERS } from "@/lib/mcp/config-adapters"
import {
  activeMcpCredentialAccount,
  adoptForeignMcpSecretRefs,
  createMcpCredentialStore,
  deleteMcpCredentials,
  externalizeMcpSecrets,
  hasMcpSecretRefs,
  resolveMcpSecrets,
} from "@/lib/mcp/credentials"
import type { McpStoredCredentials } from "@/lib/mcp/stored-credentials"
import {
  assertUniqueMcpNamespace,
  assertMcpWireConfig,
  canRunMcpServer,
  fingerprintMcpDefinition,
  normalizeMcpNamespace,
  toMcpServerSummary,
  validateMcpDefinition,
} from "@/lib/mcp/server-definition"
import { validateMcpRemoteEgress } from "@/lib/mcp/policy"
import { loggers } from "@cognia/logging"
import {
  isToolRuleTightening,
  normalizeToolRuleList,
  normalizeToolPermissionRules,
  resolveDeniedToolNames,
} from "@/lib/mcp/tool-rules"
import { applyCapabilityOverlay } from "@/lib/workspace/capability-overlay"
import { captureDatabaseScope, getDb } from "./schema"
import { filterActiveMcpConnections } from "./external-services"
import { recordTombstones } from "./tombstones"
import {
  loadWorkspaceCapabilityOverlay,
  type WorkspaceCapabilityScope,
} from "./workspace-capabilities"

function newId() {
  return "mcp_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

const mcpLog = loggers.mcp.child("server-map")

/**
 * Move plaintext credentials into the keyring and give the row its own copy of
 * any credential its definition borrowed from another server, so a stored row
 * only ever references `mcp/<its id>/…` (see `adoptForeignMcpSecretRefs`).
 */
async function vaultMcpSecrets(server: McpServer): Promise<McpServer> {
  const externalized = (await externalizeMcpSecrets(server)).server
  return (await adoptForeignMcpSecretRefs(externalized)).server
}

export async function listMcpServers(): Promise<McpServer[]> {
  return getDb().mcpServers.orderBy("name").toArray()
}

/**
 * Servers live for one workspace: globally enabled, trusted, and not switched
 * off by the workspace's capability overlay.
 *
 * The overlay can only subtract here. A server the user disabled globally, or
 * has not trusted, stays out however the workspace votes — an override is a
 * scoping preference, not a bypass of the trust gate. Pass
 * `{ workspaceScoped: false }` from surfaces that must report what is
 * installed on the machine rather than what is live in this workspace.
 */
export async function listEnabledMcpServers(
  scope?: WorkspaceCapabilityScope
): Promise<McpServer[]> {
  // `enabled` is indexed but we treat the boolean stored value as 1/0 via
  // Dexie's filtering — equality on booleans is supported.
  const rows = await getDb().mcpServers.filter(canRunMcpServer).toArray()
  const overlay = await loadWorkspaceCapabilityOverlay(scope)
  const enabled = applyCapabilityOverlay(rows, "mcpServer", overlay, { idOf: (row) => row.id })
  return filterActiveMcpConnections(enabled)
}

export async function getMcpServer(id: string): Promise<McpServer | undefined> {
  return getDb().mcpServers.get(id)
}

export async function createMcpServer(
  partial: Pick<McpServer, "name" | "transport" | "config"> & {
    enabled?: boolean
    appsEnabled?: McpServer["appsEnabled"]
    displayName?: string
    origin?: McpServerOrigin
    trust?: McpServerTrust
    /** Optional plugin origin tag (§A-6). Set by the plugin manager only. */
    pluginId?: string
    managedBy?: McpServer["managedBy"]
    toolRiskRules?: McpServer["toolRiskRules"]
    toolPermissionRules?: McpServer["toolPermissionRules"]
    /** Bare MCP tool names denied whenever this server is selected. */
    disallowedTools?: string[]
    /** Glob deny rules expanded against the server's discovered tools. */
    disallowedToolPatterns?: string[]
  }
): Promise<McpServer> {
  // The row belongs to the account that is active now. Its credentials are
  // stored first, and another account may be active by the time that is done.
  const scope = captureDatabaseScope()
  const now = Date.now()
  const origin = partial.origin ?? (partial.pluginId ? "plugin" : "manual")
  const trust = partial.trust ?? { state: "pending" as const }
  const reviewed = trust.state === "trusted" || trust.state === "legacy"
  let server: McpServer = {
    id: newId(),
    name: partial.name.trim(),
    displayName: partial.displayName?.trim() || partial.name.trim(),
    schemaVersion: 1,
    revision: 1,
    credentialVersion: 0,
    origin,
    trust,
    transport: partial.transport,
    config: partial.config,
    enabled: reviewed ? (partial.enabled ?? true) : false,
    appsEnabled: reviewed ? (partial.appsEnabled ?? {}) : {},
    // Tag the row only when explicitly provided so user-created rows stay
    // structurally identical to pre-port serialized data.
    ...(partial.pluginId !== undefined ? { pluginId: partial.pluginId } : {}),
    ...(partial.managedBy !== undefined ? { managedBy: partial.managedBy } : {}),
    ...(partial.toolRiskRules !== undefined ? { toolRiskRules: partial.toolRiskRules } : {}),
    ...(partial.toolPermissionRules !== undefined
      ? { toolPermissionRules: normalizeToolPermissionRules(partial.toolPermissionRules) }
      : {}),
    ...(partial.disallowedTools !== undefined
      ? { disallowedTools: normalizeDisallowedTools(partial.disallowedTools) }
      : {}),
    ...(partial.disallowedToolPatterns !== undefined
      ? { disallowedToolPatterns: normalizeToolRuleList(partial.disallowedToolPatterns) }
      : {}),
    createdAt: now,
    updatedAt: now,
  }
  validateMcpDefinition(server)
  const credentials = createMcpCredentialStore()
  assertUniqueMcpNamespace(server.name, await listMcpServers())
  scope.assertActive()
  server = await vaultMcpSecrets(server)
  if (!scope.isActive()) await deleteMcpCredentials(server, credentials).catch(() => undefined)
  scope.assertActive()

  const db = getDb()
  await db.transaction("rw", db.mcpServers, db.mcpServerSummaries, db.mcpSyncJobs, async () => {
    scope.assertActive()
    assertUniqueMcpNamespace(server.name, await db.mcpServers.toArray())
    await db.mcpServers.add(server)
    await db.mcpServerSummaries.put(toMcpServerSummary(server))
    // M01/M02: Use transition enqueue so re-creating a same-name projected
    // server clears any stale delete tombstone for that name.
    await enqueueSyncJobsForTransition(server.appsEnabled, server.revision ?? 1, null, server)
  })
  wakeSyncCoordinator()
  return server
}

/**
 * List MCP server rows owned by a single plugin. Used by the plugin manager
 * during disable / uninstall to enumerate rows for soft-disable / deletion.
 */
export async function listMcpServersByPlugin(pluginId: string): Promise<McpServer[]> {
  // `pluginId` is non-indexed (sparsely populated); the in-memory filter
  // matches the existing pattern used by `listEnabledMcpServers`.
  return getDb()
    .mcpServers.filter((s) => s.pluginId === pluginId)
    .toArray()
}

/**
 * Tear down the runtime gateway's warm connections to a server that can no
 * longer run (disabled, blocked, re-opened for review, deleted). Every gateway
 * operation re-checks policy anyway; this stops an idle lease from keeping a
 * revoked server's process or remote session alive. Best-effort: CLI and
 * tests may run without the gateway.
 */
async function releaseMcpServerLeases(id: string): Promise<void> {
  try {
    const { defaultMcpRuntimeGateway } = await import("@/lib/mcp/runtime-gateway")
    await defaultMcpRuntimeGateway.closeServer(id)
  } catch {
    // No live gateway in this runtime.
  }
}

async function refreshMcpServerChatSurfaces(id: string): Promise<void> {
  try {
    const { defaultMcpRuntimeGateway } = await import("@/lib/mcp/runtime-gateway")
    await defaultMcpRuntimeGateway.refreshServerChatSurfaces(id)
  } catch {
    // No live gateway in this runtime.
  }
}

export async function updateMcpServer(
  id: string,
  patch: Partial<
    Pick<
      McpServer,
      | "name"
      | "displayName"
      | "transport"
      | "config"
      | "enabled"
      | "appsEnabled"
      | "disallowedTools"
      | "disallowedToolPatterns"
      | "pluginId"
      | "managedBy"
      | "toolRiskRules"
      | "toolPermissionRules"
      | "trust"
      | "origin"
      | "credentialVersion"
    >
  >
): Promise<void> {
  const scope = captureDatabaseScope()
  const db = getDb()
  const prev = await db.mcpServers.get(id)
  if (!prev) return

  const now = Date.now()
  const nextName = patch.name?.trim() ?? prev.name
  let next: McpServer = {
    ...prev,
    ...patch,
    name: nextName,
    displayName: patch.displayName?.trim() || prev.displayName || nextName,
    schemaVersion: 1,
    revision: prev.revision ?? 1,
    credentialVersion: Math.max(prev.credentialVersion ?? 0, patch.credentialVersion ?? 0),
    origin: prev.origin ?? "manual",
    trust: prev.trust ?? { state: "legacy" },
    updatedAt: now,
  }
  if (patch.disallowedTools !== undefined) {
    next.disallowedTools = normalizeDisallowedTools(patch.disallowedTools)
  }
  if (patch.disallowedToolPatterns !== undefined) {
    next.disallowedToolPatterns = normalizeToolRuleList(patch.disallowedToolPatterns)
  }
  if (patch.toolPermissionRules !== undefined) {
    next.toolPermissionRules = normalizeToolPermissionRules(patch.toolPermissionRules)
  }
  validateMcpDefinition(next)
  assertUniqueMcpNamespace(next.name, await db.mcpServers.toArray(), id)

  // Split the fingerprint's two jobs. The executable/endpoint shape is what a
  // trust review is *about*, so any change there re-opens review. The deny
  // rules are also fingerprinted (they must invalidate the capability cache),
  // but re-reviewing on every rule edit would disable the whole server the
  // moment a user flips one tool off. So rules re-open review only when they
  // are RELAXED — handing back a tool the user had taken away — judged against
  // the tools actually discovered, so swapping pinned names for a pattern that
  // covers them still reads as a tightening.
  const shapeChanged =
    fingerprintMcpDefinition({
      ...prev,
      disallowedTools: [],
      disallowedToolPatterns: [],
      toolPermissionRules: [],
    }) !==
    fingerprintMcpDefinition({
      ...next,
      disallowedTools: [],
      disallowedToolPatterns: [],
      toolPermissionRules: [],
    })
  const knownTools = await loadMcpServerToolNames(id)
  const rulesRelaxed = !isToolRuleTightening(prev, next, knownTools)
  const materialChange = shapeChanged || rulesRelaxed
  if (materialChange) {
    next.revision = (prev.revision ?? 1) + 1
    next.trust = { state: "pending" }
    next.enabled = false
  }
  scope.assertActive()
  next = await vaultMcpSecrets(next)

  const affectedApps = mergeAffectedApps(prev.appsEnabled, next.appsEnabled)
  await db.transaction(
    "rw",
    db.mcpServers,
    db.mcpServerSummaries,
    db.mcpSyncJobs,
    db.mcpCapabilityCache,
    async () => {
      scope.assertActive()
      assertUniqueMcpNamespace(next.name, await db.mcpServers.toArray(), id)
      await db.mcpServers.put(next)
      await db.mcpServerSummaries.put(toMcpServerSummary(next, knownTools))
      // Compare NORMALIZED credential versions. A pre-governance row carries
      // `undefined`, which `next` normalizes to 0 — so a raw !== would read
      // every legacy row's first edit as a credential rotation and throw away
      // its discovered tool list, which is exactly what the per-tool rules
      // need to stay expanded.
      if (shapeChanged || (next.credentialVersion ?? 0) !== (prev.credentialVersion ?? 0)) {
        await db.mcpCapabilityCache.where("serverId").equals(id).delete()
      }
      await enqueueSyncJobsForTransition(affectedApps, next.revision ?? 1, prev, next)
    }
  )
  const credentialRotated = (next.credentialVersion ?? 0) !== (prev.credentialVersion ?? 0)
  if ((canRunMcpServer(prev) && !canRunMcpServer(next)) || credentialRotated)
    await releaseMcpServerLeases(id)
  if (canRunMcpServer(next) && (!canRunMcpServer(prev) || credentialRotated))
    await refreshMcpServerChatSurfaces(id)
  wakeSyncCoordinator()
}

export async function reviewMcpServer(id: string, trusted: boolean): Promise<void> {
  const db = getDb()
  const server = await db.mcpServers.get(id)
  if (!server) return
  const knownTools = await loadMcpServerToolNames(id)
  const now = Date.now()
  const next: McpServer = {
    ...server,
    trust: trusted
      ? {
          state: "trusted",
          reviewedFingerprint: fingerprintMcpDefinition(server),
          reviewedAt: now,
        }
      : { state: "blocked" },
    enabled: trusted ? server.enabled : false,
    updatedAt: now,
  }
  await db.transaction("rw", db.mcpServers, db.mcpServerSummaries, db.mcpSyncJobs, async () => {
    await db.mcpServers.put(next)
    await db.mcpServerSummaries.put(toMcpServerSummary(next, knownTools))
    await enqueueSyncJobsForTransition(next.appsEnabled, next.revision ?? 1, server, next)
  })
  if (!trusted) await releaseMcpServerLeases(id)
  else if (canRunMcpServer(next)) await refreshMcpServerChatSurfaces(id)
  wakeSyncCoordinator()
}

/**
 * Refresh the sync mirror's projected tool list after a discovery run.
 *
 * The capability cache is desktop-local, so without this a paired client would
 * see server names and no tools — and the tool switches it is supposed to
 * render would have nothing to render. Best-effort: a missing row (deleted
 * mid-discovery) is a no-op, never a thrown discovery.
 */
export async function projectMcpSummaryTools(
  serverId: string,
  toolNames: readonly string[]
): Promise<void> {
  const db = getDb()
  const server = await db.mcpServers.get(serverId)
  if (!server) return
  await db.mcpServerSummaries.put(toMcpServerSummary(server, toolNames))
}

/** The stores {@link deleteMcpServersInTransaction} writes. */
export function mcpServerDeletionTables(db: ReturnType<typeof getDb>) {
  return [
    db.mcpServers,
    db.mcpServerSummaries,
    db.mcpSyncJobs,
    db.mcpCapabilityCache,
    db.syncTombstones,
  ]
}

/** The account deleted rows belonged to; another may be active by the time they are finished. */
export interface McpServerDeletion {
  accountId: string
}

/**
 * Delete servers with everything derived from them. Runs in the caller's
 * transaction over {@link mcpServerDeletionTables}; once it commits, pass the
 * same rows and the result to {@link finishMcpServerDeletion}.
 */
export async function deleteMcpServersInTransaction(
  db: ReturnType<typeof getDb>,
  servers: readonly McpServer[]
): Promise<McpServerDeletion> {
  const deletion: McpServerDeletion = { accountId: activeMcpCredentialAccount() }
  if (servers.length === 0) return deletion
  const ids = servers.map((server) => server.id)
  // The summary is what paired clients mirror as `mcpServers`.
  await recordTombstones("mcpServers", ids)
  await db.mcpServers.bulkDelete(ids)
  await db.mcpServerSummaries.bulkDelete(ids)
  await db.mcpCapabilityCache.where("serverId").anyOf(ids).delete()
  // The job names the deleted server because the next projection no longer
  // knows it. Only agents Cognia actually projected it to get one: a server the
  // user configured there by hand under the same name is not ours to remove.
  for (const server of servers) {
    await enqueueSyncJobsForTransition(server.appsEnabled, server.revision ?? 1, server, null, db)
  }
  return deletion
}

/** What {@link finishMcpServerDeletion} could not remove. */
export interface McpDeletionLeftovers {
  servers: McpServer[]
  credentials: McpStoredCredentials
}

/**
 * Release what deleted servers held outside the database: gateway leases,
 * keyring secrets, OAuth tokens and their entries in other agents' configs.
 */
export async function finishMcpServerDeletion(
  servers: readonly McpServer[],
  { accountId }: McpServerDeletion
): Promise<McpDeletionLeftovers> {
  const left: McpDeletionLeftovers = {
    servers: [],
    credentials: { secretRefs: [], oauthKeys: [] },
  }
  if (servers.length === 0) return left
  const {
    eraseMcpStoredCredentials,
    hasMcpStoredCredentials,
    listMcpStoredCredentials,
    mergeMcpStoredCredentials,
  } = await import("@/lib/mcp/stored-credentials")
  for (const server of servers) {
    await releaseMcpServerLeases(server.id)
    const remaining = await eraseMcpStoredCredentials(
      await listMcpStoredCredentials([server]),
      accountId
    )
    if (!hasMcpStoredCredentials(remaining)) continue
    left.servers.push(server)
    left.credentials = mergeMcpStoredCredentials(left.credentials, remaining)
    loggers.store.warn("deleted MCP server left credentials behind", { serverId: server.id })
  }
  wakeSyncCoordinator()
  return left
}

export async function deleteMcpServer(id: string): Promise<void> {
  const db = getDb()
  const deleted = await db.transaction("rw", mcpServerDeletionTables(db), async () => {
    const server = await db.mcpServers.get(id)
    return server && { server, deletion: await deleteMcpServersInTransaction(db, [server]) }
  })
  if (deleted) await finishMcpServerDeletion([deleted.server], deleted.deletion)
}

const WRITABLE_AGENT_IDS = new Set(
  MCP_AGENT_ADAPTERS.filter((adapter) => adapter.writable).map((adapter) => adapter.id)
)

function isProjectedTrust(server: McpServer): boolean {
  return server.trust?.state === "trusted" || server.trust?.state === "legacy" || !server.trust
}

function isProjectedForAgent(server: McpServer | null, agentId: AgentId): boolean {
  return Boolean(server && server.appsEnabled?.[agentId] === true && isProjectedTrust(server))
}

function mergeAffectedApps(
  before: McpServer["appsEnabled"],
  after: McpServer["appsEnabled"]
): McpServer["appsEnabled"] {
  const affected: McpServer["appsEnabled"] = {}
  for (const [agentId, selected] of [
    ...Object.entries(before ?? {}),
    ...Object.entries(after ?? {}),
  ]) {
    if (selected) affected[agentId as AgentId] = true
  }
  return affected
}

async function enqueueOneSyncJob(
  agentId: AgentId,
  desiredRevision: number,
  tombstones: ReadonlyArray<string>,
  clearTombstones: ReadonlyArray<string> = [],
  db: ReturnType<typeof getDb> = getDb()
): Promise<void> {
  const now = Date.now()
  const prior = (await db.mcpSyncJobs.get(agentId)) as
    | (import("@cognia/agent-config-types").McpSyncJob & {
        generation?: number
        leaseToken?: string
        leaseExpiresAt?: number
      })
    | undefined
  const clearSet = new Set(clearTombstones)
  const priorTombstones = (prior?.tombstones ?? []).filter((name) => !clearSet.has(name))
  const coalescing =
    prior?.status === "pending" || prior?.status === "running" || prior?.status === "retrying"
  await db.mcpSyncJobs.put({
    id: agentId,
    desiredRevision: Math.max(desiredRevision, prior?.desiredRevision ?? 0),
    generation: (prior?.generation ?? 0) + 1,
    tombstones: [...new Set([...priorTombstones, ...tombstones])],
    status: "pending",
    attempts: 0,
    nextAttemptAt: now,
    leaseToken: undefined,
    leaseExpiresAt: undefined,
    createdAt: coalescing ? prior!.createdAt : now,
    updatedAt: now,
  } as never)
}

async function enqueueSyncJobsForTransition(
  apps: McpServer["appsEnabled"],
  desiredRevision: number,
  prev: McpServer | null,
  next: McpServer | null,
  db?: ReturnType<typeof getDb>
): Promise<void> {
  if (!apps) return
  // Use exact trimmed key equality (not case-insensitive) because JSON/TOML
  // config maps are case-sensitive: renaming "Alpha" -> "alpha" must tombstone
  // "Alpha" so the old key is not orphaned on disk (M01).
  const renamed = prev !== null && next !== null && prev.name.trim() !== next.name.trim()
  for (const [rawAgentId, selected] of Object.entries(apps)) {
    if (!selected || !WRITABLE_AGENT_IDS.has(rawAgentId as AgentId)) continue
    const agentId = rawAgentId as AgentId
    const wasProjected = isProjectedForAgent(prev, agentId)
    const willBeProjected = isProjectedForAgent(next, agentId)
    const tombstones = prev && wasProjected && (renamed || !willBeProjected) ? [prev.name] : []
    const clearTombstones = next && willBeProjected ? [next.name] : []
    await enqueueOneSyncJob(agentId, desiredRevision, tombstones, clearTombstones, db)
  }
}

function wakeSyncCoordinator(): void {
  void import("@/lib/mcp/sync-coordinator")
    .then(({ scheduleMcpSyncDrain }) => scheduleMcpSyncDrain())
    .catch(() => {
      // The durable row is the source of truth; startup will retry the drain.
    })
}

/**
 * Build the `mcpServers` map the SDK expects, keyed by server name. Entries
 * are inserted in sorted-name order so the map serializes identically across
 * turns — unstable key order silently breaks provider prompt-cache prefix
 * matching.
 */
export function buildMcpServerMap(servers: McpServer[]): Record<string, McpServerWireConfig> {
  const out: Record<string, McpServerWireConfig> = {}
  const namespaces = new Set<string>()
  const sorted = [...servers].sort((a, b) => a.name.localeCompare(b.name))
  for (const s of sorted) {
    if (!s.enabled) continue
    const normalized = normalizeMcpNamespace(s.name)
    if (namespaces.has(normalized)) {
      throw new Error(`Duplicate MCP namespace: ${s.name}`)
    }
    namespaces.add(normalized)
    if (s.transport !== "stdio") {
      const config = s.config as Record<string, unknown>
      try {
        validateMcpRemoteEgress(String(config.url ?? ""), config.allowPrivateNetwork === true)
      } catch (error) {
        // Drop just this server. Throwing here used to abandon the whole map,
        // so ONE endpoint the egress guard refuses — a saved `http://` URL, a
        // typo — silently removed EVERY MCP server from the turn, including
        // the stdio ones the guard never looks at. The caller's catch reported
        // that as a single line about the first bad URL, which reads like one
        // server being skipped rather than all of them being dropped.
        //
        // Skipping is strictly no less restrictive than throwing: the refused
        // endpoint is still never projected into an SDK session. The refusal
        // is logged per server so a disappearing tool namespace is traceable
        // to the server and the reason.
        mcpLog.warn("Excluded MCP server from this turn: remote egress refused", {
          server: s.name,
          transport: s.transport,
          reason: error instanceof Error ? error.message : String(error),
        })
        namespaces.delete(normalized)
        continue
      }
    }
    const config = { ...s.config, type: s.transport }
    try {
      assertMcpWireConfig(config)
      out[s.name] = config
    } catch (error) {
      mcpLog.warn("Excluded MCP server from this turn: invalid send config", {
        server: s.name,
        transport: s.transport,
        reason: error instanceof Error ? error.message : String(error),
      })
      namespaces.delete(normalized)
    }
  }
  return out
}

function normalizeDisallowedTools(tools: readonly string[]): string[] {
  return [...new Set(tools.map((tool) => tool.trim()).filter(Boolean))].sort()
}

/**
 * Tool names from this server's freshest capability-cache row, or `[]` when
 * nothing has been discovered yet. Expired rows still count here: an expiry
 * means "re-discover before connecting", not "forget which tools exist", and
 * dropping the names would silently un-expand every glob deny rule.
 */
export async function loadMcpServerToolNames(serverId: string): Promise<string[]> {
  try {
    const rows = await getDb().mcpCapabilityCache.where("serverId").equals(serverId).toArray()
    if (rows.length === 0) return []
    const freshest = rows.reduce((best, row) => (row.updatedAt > best.updatedAt ? row : best))
    return freshest.tools.map((tool) => tool.name).filter(Boolean)
  } catch {
    // No Dexie (CLI / tests): patterns simply do not expand.
    return []
  }
}

/**
 * Send-path resolver: the SDK-namespaced deny list for the servers attached to
 * this turn, with every glob rule expanded against that server's discovered
 * tools. Async because the expansion needs the capability cache; callers that
 * already hold the tool names use {@link buildMcpDisallowedToolNames}.
 */
export async function resolveMcpDisallowedToolNames(
  servers: ReadonlyArray<
    Pick<McpServer, "id" | "name" | "disallowedTools" | "disallowedToolPatterns">
  >
): Promise<string[]> {
  const knownTools = new Map<string, string[]>()
  await Promise.all(
    servers
      .filter((server) => (server.disallowedToolPatterns?.length ?? 0) > 0)
      .map(async (server) => {
        knownTools.set(server.name, await loadMcpServerToolNames(server.id))
      })
  )
  return buildMcpDisallowedToolNames(servers, knownTools)
}

/** Build per-server glob deny pattern map for live sidecar enforcement. */
export function buildMcpDisallowedToolPatterns(
  servers: ReadonlyArray<Pick<McpServer, "name" | "disallowedToolPatterns">>
): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const server of servers) {
    const patterns = normalizeToolRuleList(server.disallowedToolPatterns)
    if (patterns.length > 0) {
      result[server.name.trim()] = patterns
    }
  }
  return result
}

/**
 * Load cached tool metadata from `mcpCapabilityCache` keyed by runtime server
 * name so the AI SDK sidecar can lazily connect deferred MCP servers at 0ms
 * Turn-1 latency.
 */
export async function loadMcpCachedToolsForServers(
  servers: ReadonlyArray<Pick<McpServer, "id" | "name">>
): Promise<Record<string, import("@cognia/agent-config-types").McpCachedToolEntry[]>> {
  const result: Record<string, import("@cognia/agent-config-types").McpCachedToolEntry[]> = {}
  await Promise.all(
    servers.map(async (server) => {
      try {
        const rows = await getDb().mcpCapabilityCache.where("serverId").equals(server.id).toArray()
        if (rows.length === 0) return
        const freshest = rows.reduce((best, row) => (row.updatedAt > best.updatedAt ? row : best))
        const tools = freshest.tools
          .filter((tool) => typeof tool.name === "string" && tool.name.length > 0)
          .map((tool) => ({
            name: tool.name,
            ...(typeof tool.description === "string" ? { description: tool.description } : {}),
            ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
            ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}),
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
          }))
        if (tools.length > 0) {
          result[server.name.trim()] = tools
        }
      } catch {
        // No Dexie (CLI / tests): skip lazy cache metadata; sidecar falls back to eager connect.
      }
    })
  )
  return result
}

/** Convert selected servers' bare deny rules into Claude SDK MCP tool names. */
export function buildMcpDisallowedToolNames(
  servers: ReadonlyArray<Pick<McpServer, "name" | "disallowedTools" | "disallowedToolPatterns">>,
  /** Discovered tool names per server name, so glob rules can be expanded. */
  knownToolsByServerName: ReadonlyMap<string, readonly string[]> = new Map()
): string[] {
  const denied = new Set<string>()
  for (const server of servers) {
    // Claude SDK prefixes MCP tools with the exact key used in the server map.
    // Preserve that runtime namespace; lower-casing here would make deny rules
    // miss servers whose valid configured name contains upper-case letters.
    const namespace = server.name.trim()
    const tools = resolveDeniedToolNames(server, knownToolsByServerName.get(server.name) ?? [])
    for (const tool of tools) {
      denied.add(`mcp__${namespace}__${tool}`)
    }
  }
  return [...denied].sort()
}

async function resolveMcpServerDefinitions(
  servers: McpServer[],
  resolveConfig: (config: McpServer["config"]) => Promise<Record<string, unknown>>
): Promise<McpServer[]> {
  return Promise.all(
    servers.map(async (server) =>
      hasMcpSecretRefs(server.config)
        ? { ...server, config: (await resolveConfig(server.config)) as never }
        : server
    )
  )
}

/** Resolve keyring-backed values before projecting an SDK-compatible map. */
export async function buildMcpServerMapResolved(
  servers: McpServer[],
  resolveConfig: (
    config: McpServer["config"]
  ) => Promise<Record<string, unknown>> = resolveMcpSecrets
): Promise<Record<string, McpServerWireConfig>> {
  return buildMcpServerMap(await resolveMcpServerDefinitions(servers, resolveConfig))
}

/** A remote MCP server's stored OAuth state, projected for header injection. */
export interface McpAuthInjection {
  accessToken?: string
  /** Absolute expiry (epoch ms), when the provider returned one. */
  expiresAtMs?: number
}

export interface BuildMcpAuthDeps {
  /** Load by stable server ID, with the namespace available for legacy fallback. */
  loadEntry: (serverId: string, legacyName: string) => Promise<McpAuthInjection | undefined>
  /** Optionally refresh a near-expiry token; returns the refreshed entry. */
  refresh?: (serverName: string) => Promise<McpAuthInjection | undefined>
  /** Refresh when the token expires within this many ms. Default 60s. */
  refreshSkewMs?: number
  now?: () => number
  resolveConfig?: (config: McpServer["config"]) => Promise<Record<string, unknown>>
}

/**
 * Like {@link buildMcpServerMap}, but injects `Authorization: Bearer <token>`
 * into each remote (sse/http) server's `headers` from its stored OAuth entry —
 * the desktop's send-time auth for OAuth-protected MCP servers. The Claude
 * Agent SDK's `mcpServers` config has no `authProvider` hook, so a static
 * header (refreshed just-in-time) is the only auth lever on the Anthropic path;
 * the ai-sdk path consumes the same `requestInit.headers`.
 *
 * Pure given its injected deps so it unit-tests without the keyring. stdio
 * servers and servers with no stored token pass through unchanged.
 */
export async function buildMcpServerMapWithAuth(
  servers: McpServer[],
  deps: BuildMcpAuthDeps
): Promise<Record<string, McpServerWireConfig>> {
  const resolvedServers = await resolveMcpServerDefinitions(
    servers,
    deps.resolveConfig ?? resolveMcpSecrets
  )
  const base = buildMcpServerMap(resolvedServers)
  const now = deps.now ?? (() => Date.now())
  const skew = deps.refreshSkewMs ?? 60_000
  const byName = new Map(resolvedServers.filter((s) => s.enabled).map((s) => [s.name, s]))
  const entries = await Promise.all(
    Object.entries(base).map(async ([name, cfg]) => {
      const server = byName.get(name)
      if (!server || server.transport === "stdio" || !("url" in cfg)) {
        return [name, cfg] as const
      }
      let entry: McpAuthInjection | undefined
      try {
        entry = await deps.loadEntry(server.id, name)
        if (entry?.expiresAtMs && deps.refresh && entry.expiresAtMs - now() < skew) {
          entry = (await deps.refresh(name)) ?? entry
        }
      } catch {
        // Auth lookup is best-effort — fall back to the un-authed config.
        entry = undefined
      }
      if (entry?.accessToken) {
        const existing = cfg.headers ?? {}
        return [
          name,
          { ...cfg, headers: { ...existing, Authorization: `Bearer ${entry.accessToken}` } },
        ] as const
      } else {
        return [name, cfg] as const
      }
    })
  )
  return Object.fromEntries(entries)
}

export const MCP_TRANSPORTS: McpTransport[] = ["stdio", "sse", "http"]

export type McpImportStrategy = "skip" | "duplicate" | "overwrite"

export interface McpImportDraft {
  name: string
  displayName?: string
  transport: McpTransport
  config: McpServerConfig
}

export interface McpBulkImportResult {
  created: number
  updated: number
  skipped: number
  errored: Array<{ name: string; error: string }>
}

/**
 * Bulk-create MCP servers from drafts. On name collision (case-insensitive),
 * behavior depends on `strategy`:
 *   - skip: leave the existing record alone; counted as `skipped`.
 *   - duplicate: create with " (imported)" suffix on the name.
 *   - overwrite: update the existing record.
 */
export async function bulkImportMcpServers(
  drafts: McpImportDraft[],
  strategy: McpImportStrategy = "skip",
  origin: Extract<
    McpServerOrigin,
    "agent-import" | "project-import" | "plugin" | "preset"
  > = "agent-import"
): Promise<McpBulkImportResult> {
  const result: McpBulkImportResult = {
    created: 0,
    updated: 0,
    skipped: 0,
    errored: [],
  }
  const db = getDb()
  const existing = await listMcpServers()
  const byName = new Map(existing.map((s) => [normalizeMcpNamespace(s.name), s]))
  const creates: McpServer[] = []
  const updates: McpServer[] = []
  const updateTransitions: Array<{ prev: McpServer; next: McpServer }> = []

  for (const draft of drafts) {
    try {
      const baseName = draft.name?.trim()
      if (!baseName) throw new Error("Server is missing a name.")
      let name = baseName
      let collision = byName.get(normalizeMcpNamespace(name))
      if (collision && strategy === "skip") {
        result.skipped += 1
        continue
      }
      if (collision && strategy === "duplicate") {
        let suffix = 1
        do {
          name = `${baseName}-imported${suffix === 1 ? "" : `-${suffix}`}`
          suffix += 1
          collision = byName.get(normalizeMcpNamespace(name))
        } while (collision)
      }

      const now = Date.now()
      if (collision && strategy === "overwrite") {
        let next: McpServer = {
          ...collision,
          displayName: draft.displayName?.trim() || collision.displayName,
          transport: draft.transport,
          config: draft.config,
          revision: (collision.revision ?? 1) + 1,
          trust: { state: "pending" },
          enabled: false,
          updatedAt: now,
        }
        validateMcpDefinition(next)
        next = await vaultMcpSecrets(next)
        updates.push(next)
        updateTransitions.push({ prev: collision, next })
        byName.set(normalizeMcpNamespace(next.name), next)
        result.updated += 1
        continue
      }

      let next: McpServer = {
        id: newId(),
        name,
        displayName: draft.displayName?.trim() || name,
        schemaVersion: 1,
        revision: 1,
        credentialVersion: 0,
        origin,
        trust: { state: "pending" },
        transport: draft.transport,
        config: draft.config,
        enabled: false,
        appsEnabled: {},
        createdAt: now,
        updatedAt: now,
      }
      validateMcpDefinition(next)
      assertUniqueMcpNamespace(next.name, [...byName.values()])
      next = await vaultMcpSecrets(next)
      creates.push(next)
      byName.set(normalizeMcpNamespace(next.name), next)
      result.created += 1
    } catch (err) {
      result.errored.push({
        name: draft.name ?? "(unnamed)",
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (creates.length || updates.length) {
    await db.transaction(
      "rw",
      db.mcpServers,
      db.mcpServerSummaries,
      db.mcpSyncJobs,
      db.mcpCapabilityCache,
      async () => {
        const current = await db.mcpServers.toArray()
        for (const server of creates) {
          assertUniqueMcpNamespace(server.name, current)
          current.push(server)
        }
        if (creates.length) await db.mcpServers.bulkAdd(creates)
        if (updates.length) await db.mcpServers.bulkPut(updates)
        await db.mcpServerSummaries.bulkPut(
          [...creates, ...updates].map((row) => toMcpServerSummary(row))
        )
        for (const { prev, next } of updateTransitions) {
          await db.mcpCapabilityCache.where("serverId").equals(next.id).delete()
          // M01: Overwriting a previously projected server resets trust to
          // `pending`; emit tombstones so its old config is removed from agents.
          await enqueueSyncJobsForTransition(
            mergeAffectedApps(prev.appsEnabled, next.appsEnabled),
            next.revision ?? 1,
            prev,
            next
          )
        }
      }
    )
    wakeSyncCoordinator()
  }
  return result
}

/**
 * Parse the `mcpServers` block from a Claude Code user config (`~/.claude.json`)
 * into our import-ready draft shape. Forgiving — skips malformed entries.
 *
 * Delegates to {@link CLAUDE_CODE_AGENT}, which also folds in
 * `projects[].mcpServers`.
 */
export function parseClaudeMcpConfig(raw: unknown): McpImportDraft[] {
  return CLAUDE_CODE_AGENT.parse(raw)
}
