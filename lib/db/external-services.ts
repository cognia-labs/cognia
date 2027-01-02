import type { McpServer } from "@cognia/agent-config-types"
import type {
  CapabilityGrant,
  OpenApiImportRow,
  ServiceConnection,
  ServiceConnectionStatus,
} from "@cognia/plugin-contract/types/external-service"

import {
  canToggleServiceConnection,
  managedMcpHold,
  projectServiceConnection,
  restoredServiceStatus,
  type ManagedMcpHold,
} from "@/lib/external-services/suspension"
import { enqueueSyncJobsForConnectionChange, wakeSyncCoordinator } from "./mcp-sync-jobs"
import { getDb } from "./schema"
import type { DerivedDataTarget } from "@/lib/external-services/derived-data-registry"

/** Cleanup is an access generation barrier: new work waits for the old generation to disappear. */
export async function hasPendingConnectionCleanup(
  ref: string,
  consumerPluginId: string
): Promise<boolean> {
  return (
    (await getDb()
      .integrationAudit.where("kind")
      .equals("access.cleanup.pending")
      .filter((row) => {
        const target = row.detail?.target as DerivedDataTarget | undefined
        if (!target || target.kind === "integration-account") return false
        return target.kind === "plugin-data"
          ? target.pluginId === consumerPluginId
          : target.ref === ref &&
              (target.kind === "connection" || target.consumerPluginId === consumerPluginId)
      })
      .count()) > 0
  )
}

export class ConnectionAccessCleanupPending extends Error {
  constructor() {
    super("Connection access cleanup is still pending")
    this.name = "ConnectionAccessCleanupPending"
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

function assertConnection(connection: ServiceConnection): void {
  if (!connection.id || !connection.serviceId || !connection.providerId) {
    throw new Error("Service connection identity is incomplete")
  }
  if (!connection.runtimeTargetId || !connection.providerFingerprint) {
    throw new Error("Service connection runtime target and fingerprint are required")
  }
  if (connection.enabledSurfaces.length === 0) {
    throw new Error("Service connection must enable at least one surface")
  }
}

export async function putServiceConnection(
  connection: ServiceConnection
): Promise<ServiceConnection> {
  assertConnection(connection)
  const db = getDb()
  const mcp = connection.providerRef.kind === "mcp"
  const row = await db.transaction(
    "rw",
    // Callers project account rows inside a transaction that holds no MCP table.
    mcp ? [db.serviceConnections, db.mcpServers, db.mcpSyncJobs] : [db.serviceConnections],
    async () => {
      const current = await db.serviceConnections.get(connection.id)
      const row = projectServiceConnection(current, connection)
      await db.serviceConnections.put(row)
      if (mcp) await enqueueSyncJobsForConnectionChange([{ before: current, after: row }], db)
      return row
    }
  )
  if (mcp) wakeSyncCoordinator()
  return row
}

export async function getServiceConnection(id: string): Promise<ServiceConnection | undefined> {
  return getDb().serviceConnections.get(id)
}

export async function listServiceConnections(
  filter: {
    pluginId?: string
    serviceId?: string
    status?: ServiceConnectionStatus
  } = {}
): Promise<ServiceConnection[]> {
  const table = getDb().serviceConnections
  const rows = await (
    filter.pluginId !== undefined
      ? table.where("pluginId").equals(filter.pluginId)
      : filter.status !== undefined
        ? table.where("status").equals(filter.status)
        : table
  ).toArray()
  return rows
    .filter(
      (row) =>
        (filter.pluginId === undefined || row.pluginId === filter.pluginId) &&
        (filter.serviceId === undefined || row.serviceId === filter.serviceId) &&
        (filter.status === undefined || row.status === filter.status)
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

export async function updateServiceConnectionStatus(
  id: string,
  status: ServiceConnectionStatus | "resume"
): Promise<ServiceConnection> {
  const db = getDb()
  const tables = [db.serviceConnections, db.mcpCapabilityCache, db.mcpServers, db.mcpSyncJobs]
  const updated = await db.transaction("rw", tables, async () => {
    const current = await db.serviceConnections.get(id)
    if (!current) throw new Error(`Service connection "${id}" was not found`)
    if (
      status === "resume" &&
      (current.status !== "suspended" || !canToggleServiceConnection(current))
    ) {
      return current
    }
    const { suspendedFromStatus, suspendedBy, ...rest } = current
    const updatedAt = nowIso()
    let row: ServiceConnection
    if (status === "suspended") {
      row = {
        ...rest,
        status,
        suspendedBy: suspendedBy === "plugin" || suspendedBy === "both" ? "both" : "user",
        suspendedFromStatus: current.status === "suspended" ? suspendedFromStatus : current.status,
        updatedAt,
      }
      if (current.providerRef.kind === "mcp") {
        await db.mcpCapabilityCache.where("serverId").equals(current.providerRef.serverId).delete()
      }
    } else if (status === "resume") {
      row =
        suspendedBy === "both"
          ? { ...current, suspendedBy: "plugin", updatedAt }
          : { ...rest, status: restoredServiceStatus(current), updatedAt }
    } else if (current.status === "suspended") {
      row = { ...current, suspendedFromStatus: status, updatedAt }
    } else {
      row = { ...rest, status, updatedAt }
    }
    await db.serviceConnections.put(row)
    await enqueueSyncJobsForConnectionChange([{ before: current, after: row }], db)
    return row
  })
  if (updated.providerRef.kind === "mcp") wakeSyncCoordinator()
  return updated
}

/** Rewrite some of a plugin's connections, and other apps' configs with them. */
async function modifyPluginConnections(
  pluginId: string,
  matches: (row: ServiceConnection) => boolean,
  modify: (row: ServiceConnection) => void
): Promise<void> {
  const db = getDb()
  const updatedAt = nowIso()
  const changes: Array<{ before: ServiceConnection; after: ServiceConnection }> = []
  await db.transaction("rw", db.serviceConnections, db.mcpServers, db.mcpSyncJobs, async () => {
    await db.serviceConnections
      .where("pluginId")
      .equals(pluginId)
      .filter(matches)
      .modify((row) => {
        const before = { ...row }
        modify(row)
        row.updatedAt = updatedAt
        changes.push({ before, after: { ...row } })
      })
    await enqueueSyncJobsForConnectionChange(changes, db)
  })
  if (changes.some(({ after }) => after.providerRef.kind === "mcp")) wakeSyncCoordinator()
}

export async function suspendPluginServiceConnections(pluginId: string): Promise<number> {
  let suspended = 0
  await modifyPluginConnections(pluginId, canToggleServiceConnection, (row) => {
    if (row.status === "suspended") {
      row.suspendedBy = "both"
    } else {
      row.suspendedFromStatus = row.status
      row.status = "suspended"
      row.suspendedBy = "plugin"
      suspended++
    }
  })
  return suspended
}

export async function resumePluginServiceConnections(pluginId: string): Promise<number> {
  let resumed = 0
  await modifyPluginConnections(
    pluginId,
    (row) => row.suspendedBy === "plugin" || row.suspendedBy === "both",
    (row) => {
      if (row.suspendedBy === "both") {
        row.suspendedBy = "user"
      } else {
        row.status = restoredServiceStatus(row)
        delete row.suspendedFromStatus
        delete row.suspendedBy
        resumed++
      }
    }
  )
  return resumed
}

export function managedMcpConnectionId(pluginId: string, serviceId: string, providerId: string) {
  return `plugin:${pluginId}:${serviceId}:${providerId}:account`
}

export function matchesActiveMcpConnection(
  server: McpServer,
  connection: ServiceConnection | undefined
): boolean {
  return Boolean(server.managedBy) && managedMcpHold(server, connection) === null
}

/** Why each held managed server may not be used. Servers that are free to run are absent. */
export async function loadManagedMcpHolds(
  servers: readonly McpServer[]
): Promise<Map<string, ManagedMcpHold>> {
  const managed = servers.flatMap((server) =>
    server.managedBy
      ? [
          {
            server,
            connectionId: managedMcpConnectionId(
              server.managedBy.pluginId,
              server.managedBy.serviceId,
              server.managedBy.providerId
            ),
          },
        ]
      : []
  )
  if (managed.length === 0) return new Map()
  const rows = await getDb().serviceConnections.bulkGet(
    managed.map(({ connectionId }) => connectionId)
  )
  return new Map(
    managed.flatMap(({ server }, index) => {
      const hold = managedMcpHold(server, rows[index])
      return hold ? [[server.id, hold] as const] : []
    })
  )
}

export async function getActiveManagedMcpConnection(
  server: McpServer,
  revision?: string
): Promise<ServiceConnection | undefined> {
  const owner = server.managedBy
  if (!owner) return
  const row = await getServiceConnection(
    managedMcpConnectionId(owner.pluginId, owner.serviceId, owner.providerId)
  )
  return matchesActiveMcpConnection(server, row) &&
    (revision === undefined || row?.updatedAt === revision)
    ? row
    : undefined
}

export async function filterActiveMcpConnections(servers: McpServer[]): Promise<McpServer[]> {
  const holds = await loadManagedMcpHolds(servers)
  return holds.size === 0 ? servers : servers.filter((server) => !holds.has(server.id))
}

export async function putCapabilityGrant(grant: CapabilityGrant): Promise<CapabilityGrant> {
  if (!grant.id || !grant.connectionId || !grant.providerFingerprint) {
    throw new Error("Capability grant identity is incomplete")
  }
  if (grant.operationPatterns.length === 0) {
    throw new Error("Capability grant requires at least one operation pattern")
  }
  if (
    grant.consumerPluginId !== undefined &&
    (typeof grant.consumerPluginId !== "string" || !grant.consumerPluginId.trim())
  ) {
    throw new Error("Capability grant consumerPluginId must be non-empty")
  }
  if (
    grant.connectionRevision !== undefined &&
    (!Number.isSafeInteger(grant.connectionRevision) || grant.connectionRevision < 1)
  ) {
    throw new Error("Capability grant connectionRevision must be a positive integer")
  }
  const db = getDb()
  return db.transaction(
    "rw",
    db.serviceConnections,
    db.capabilityGrants,
    db.integrationAudit,
    async () => {
      const connection = await getServiceConnection(grant.connectionId)
      if (!connection) throw new Error(`Service connection "${grant.connectionId}" was not found`)
      if (connection.providerFingerprint !== grant.providerFingerprint) {
        throw new Error("Capability grant fingerprint does not match the service connection")
      }
      if (
        grant.consumerPluginId &&
        connection.providerRef.kind === "integration" &&
        connection.providerRef.authConnectionRef &&
        (await hasPendingConnectionCleanup(
          connection.providerRef.authConnectionRef,
          grant.consumerPluginId
        ))
      )
        throw new ConnectionAccessCleanupPending()
      await db.capabilityGrants.put(grant)
      return grant
    }
  )
}

/** The grants of one connection, or of several in one read. */
export async function listCapabilityGrants(
  connectionId: string | string[],
  options: { includeExpired?: boolean; now?: string } = {}
): Promise<CapabilityGrant[]> {
  const rows = await getDb().capabilityGrants.where("connectionId").anyOf(connectionId).toArray()
  const now = options.now ?? nowIso()
  return rows.filter(
    (row) => options.includeExpired || row.expiresAt === undefined || row.expiresAt > now
  )
}

export async function removeCapabilityGrant(id: string): Promise<void> {
  await getDb().capabilityGrants.delete(id)
}

/** Active grants for one business plugin on its projected service connection. */
export async function listConsumerGrants(
  connectionId: string,
  consumerPluginId: string
): Promise<CapabilityGrant[]> {
  const now = nowIso()
  return getDb()
    .capabilityGrants.where("[connectionId+consumerPluginId]")
    .equals([connectionId, consumerPluginId])
    .filter((grant) => grant.expiresAt === undefined || grant.expiresAt > now)
    .toArray()
}

export async function invalidateCapabilityGrants(
  connectionId: string,
  providerFingerprint?: string
): Promise<number> {
  const collection = getDb().capabilityGrants.where("connectionId").equals(connectionId)
  if (!providerFingerprint) return collection.delete()
  return collection.filter((grant) => grant.providerFingerprint !== providerFingerprint).delete()
}

export async function removeServiceConnection(id: string): Promise<void> {
  const db = getDb()
  const tables = [db.serviceConnections, db.capabilityGrants, db.mcpServers, db.mcpSyncJobs]
  const removed = await db.transaction("rw", tables, async () => {
    const before = await db.serviceConnections.get(id)
    await db.capabilityGrants.where("connectionId").equals(id).delete()
    await db.serviceConnections.delete(id)
    if (before) await enqueueSyncJobsForConnectionChange([{ before }], db)
    return before
  })
  if (removed?.providerRef.kind === "mcp") wakeSyncCoordinator()
}

export async function putOpenApiImport(row: OpenApiImportRow): Promise<OpenApiImportRow> {
  if (!row.id || !row.serviceId || !row.providerId || !row.documentFingerprint) {
    throw new Error("OpenAPI import identity is incomplete")
  }
  const bytes = (value: string) => new TextEncoder().encode(value).byteLength
  const externalBytes = Object.values(row.externalDocuments ?? {}).reduce(
    (total, document) => total + bytes(document),
    0
  )
  if (bytes(row.document) > 2 * 1024 * 1024 || externalBytes > 8 * 1024 * 1024) {
    throw new Error("OpenAPI document exceeds the import size limit")
  }
  await getDb().openApiImports.put(row)
  return row
}

/**
 * Store an import with its connection. Replacing one keeps a pause in place
 * and drops the grants given for what the import was before.
 */
export async function putOpenApiImportConnection(
  row: OpenApiImportRow,
  connection: ServiceConnection
): Promise<ServiceConnection> {
  assertConnection(connection)
  if (connection.providerRef.kind !== "openapi" || connection.providerRef.importId !== row.id) {
    throw new Error("OpenAPI connection does not reference its import")
  }
  const db = getDb()
  return db.transaction(
    "rw",
    [db.openApiImports, db.serviceConnections, db.capabilityGrants],
    async () => {
      const current = await db.serviceConnections.get(connection.id)
      const stored = projectServiceConnection(current, connection)
      await putOpenApiImport(row)
      await db.serviceConnections.put(stored)
      await db.capabilityGrants
        .where("connectionId")
        .equals(connection.id)
        .filter((grant) => grant.providerFingerprint !== connection.providerFingerprint)
        .delete()
      return stored
    }
  )
}

/** Remove an import with its connections and every grant on them. */
export async function removeOpenApiImport(id: string): Promise<void> {
  const db = getDb()
  await db.transaction(
    "rw",
    [db.openApiImports, db.serviceConnections, db.capabilityGrants],
    async () => {
      const connectionIds = await db.serviceConnections
        .filter((row) => row.providerRef.kind === "openapi" && row.providerRef.importId === id)
        .primaryKeys()
      await db.capabilityGrants.where("connectionId").anyOf(connectionIds).delete()
      await db.serviceConnections.bulkDelete(connectionIds)
      await db.openApiImports.delete(id)
    }
  )
}

export async function listOpenApiImports(): Promise<OpenApiImportRow[]> {
  return getDb().openApiImports.orderBy("updatedAt").reverse().toArray()
}

export async function getOpenApiImport(id: string): Promise<OpenApiImportRow | undefined> {
  return getDb().openApiImports.get(id)
}

export interface RemovedExternalServiceState {
  connectionIds: string[]
  mcpServerIds: string[]
  integrationAccountIds: string[]
  browserProfileIds: string[]
  openApiImportIds: string[]
}

/**
 * Remove all durable control-plane state owned by a plugin. The returned
 * provider references let lifecycle code erase keychain secrets and provider
 * caches after the atomic database deletion succeeds.
 */
export async function removePluginExternalServiceState(
  pluginId: string
): Promise<RemovedExternalServiceState> {
  const db = getDb()
  const connections = await db.serviceConnections.where("pluginId").equals(pluginId).toArray()
  const connectionIds = connections.map((row) => row.id)
  const openApiImports = await db.openApiImports.where("pluginId").equals(pluginId).toArray()
  const mcpServerIds = connections.flatMap((row) =>
    row.providerRef.kind === "mcp" ? [row.providerRef.serverId] : []
  )
  const integrationAccountIds = [
    ...new Set([
      ...connections.flatMap((row) =>
        row.providerRef.kind === "integration" ? [row.providerRef.accountId] : []
      ),
      ...(await db.integrationAccounts.where("pluginId").equals(pluginId).toArray()).map(
        (row) => row.id
      ),
    ]),
  ]
  const browserProfileIds = connections.flatMap((row) =>
    row.providerRef.kind === "browser" ? [row.providerRef.profileId] : []
  )

  await db.transaction(
    "rw",
    [
      db.serviceConnections,
      db.capabilityGrants,
      db.openApiImports,
      db.mcpCapabilityCache,
      db.mcpServers,
      db.mcpSyncJobs,
    ],
    async () => {
      for (const connectionId of connectionIds) {
        await db.capabilityGrants.where("connectionId").equals(connectionId).delete()
      }
      await db.serviceConnections.bulkDelete(connectionIds)
      await db.openApiImports.bulkDelete(openApiImports.map((row) => row.id))
      for (const serverId of mcpServerIds) {
        await db.mcpCapabilityCache.where("serverId").equals(serverId).delete()
      }
      await enqueueSyncJobsForConnectionChange(
        connections.map((before) => ({ before })),
        db
      )
    }
  )
  if (mcpServerIds.length > 0) wakeSyncCoordinator()
  return {
    connectionIds,
    mcpServerIds,
    integrationAccountIds,
    browserProfileIds,
    openApiImportIds: openApiImports.map((row) => row.id),
  }
}
