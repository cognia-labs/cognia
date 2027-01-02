/**
 * Durable requests to rewrite an external app's MCP config.
 *
 * A server write and a service-connection write both change what Cognia keeps
 * in those files, so both queue here, inside their own transaction.
 */

import type { AgentId, McpServer } from "@cognia/agent-config-types"
import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"

import { managedMcpHold } from "@/lib/external-services/suspension"
import { MCP_AGENT_ADAPTERS } from "@/lib/mcp/config-adapters"
import { isProjectedToAgent } from "@/lib/mcp/server-definition"
import { getDb } from "./schema"

function isWritableAgent(agentId: string): agentId is AgentId {
  return MCP_AGENT_ADAPTERS.some((adapter) => adapter.writable && adapter.id === agentId)
}

/** A server with the connection its plugin manages it through, as they were or will be stored. */
export interface McpProjectionState {
  server: McpServer
  connection?: ServiceConnection
}

/** Whether `syncToAgent` keeps this server in the agent's file in this state. */
function isProjected(
  state: McpProjectionState | null,
  agentId: AgentId
): state is McpProjectionState {
  return (
    state !== null &&
    isProjectedToAgent(state.server, agentId) &&
    managedMcpHold(state.server, state.connection) === null
  )
}

async function enqueueOneSyncJob(
  agentId: AgentId,
  desiredRevision: number,
  tombstones: ReadonlyArray<string>,
  clearTombstones: ReadonlyArray<string>,
  db: ReturnType<typeof getDb>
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

/**
 * Queue a rewrite for every writable agent in `apps`, naming what has to leave
 * its file. Only a name Cognia projected there is removed: an entry the user
 * wrote under the same name is not ours.
 */
export async function enqueueSyncJobsForTransition(
  apps: McpServer["appsEnabled"],
  desiredRevision: number,
  prev: McpProjectionState | null,
  next: McpProjectionState | null,
  db: ReturnType<typeof getDb> = getDb()
): Promise<void> {
  if (!apps) return
  // Use exact trimmed key equality (not case-insensitive) because JSON/TOML
  // config maps are case-sensitive: renaming "Alpha" -> "alpha" must tombstone
  // "Alpha" so the old key is not orphaned on disk (M01).
  const renamed =
    prev !== null && next !== null && prev.server.name.trim() !== next.server.name.trim()
  for (const [agentId, selected] of Object.entries(apps)) {
    if (!selected || !isWritableAgent(agentId)) continue
    const willBeProjected = isProjected(next, agentId)
    const tombstones =
      isProjected(prev, agentId) && (renamed || !willBeProjected) ? [prev.server.name] : []
    const clearTombstones = willBeProjected ? [next.server.name] : []
    await enqueueOneSyncJob(agentId, desiredRevision, tombstones, clearTombstones, db)
  }
}

/**
 * Queue what changes when a managed server's connection is paused, resumed or
 * replaced while the server row stays as it is.
 */
export async function enqueueSyncJobsForConnectionChange(
  changes: ReadonlyArray<{ before?: ServiceConnection; after?: ServiceConnection }>,
  db: ReturnType<typeof getDb>
): Promise<void> {
  const serverOf = ({ before, after }: (typeof changes)[number]) => {
    const ref = (after ?? before)?.providerRef
    return ref?.kind === "mcp" ? ref.serverId : undefined
  }
  const ids = [...new Set(changes.flatMap((change) => serverOf(change) ?? []))]
  if (ids.length === 0) return
  const servers = new Map(
    (await db.mcpServers.bulkGet(ids)).flatMap((server) =>
      server ? [[server.id, server] as const] : []
    )
  )
  for (const change of changes) {
    const server = servers.get(serverOf(change) ?? "")
    if (!server) continue
    const { before, after } = change
    if ((managedMcpHold(server, before) === null) === (managedMcpHold(server, after) === null))
      continue
    await enqueueSyncJobsForTransition(
      server.appsEnabled,
      server.revision ?? 1,
      { server, connection: before },
      { server, connection: after },
      db
    )
  }
}

export function wakeSyncCoordinator(): void {
  void import("@/lib/mcp/sync-coordinator")
    .then(({ scheduleMcpSyncDrain }) => scheduleMcpSyncDrain())
    .catch(() => {
      // The durable row is the source of truth; startup will retry the drain.
    })
}
