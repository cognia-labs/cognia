"use client"

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import type { McpServer } from "@cognia/agent-config-types"
import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"
import {
  getServiceConnection,
  listServiceConnections,
  matchesActiveMcpConnection,
  updateServiceConnectionStatus,
} from "@/lib/db/external-services"
import { getDb } from "@/lib/db/schema"
import {
  getExternalServiceCatalogRevision,
  listExternalCapabilities,
  listExternalServices,
  subscribeExternalServiceCatalog,
} from "@/lib/external-services/catalog"
import {
  buildServiceViews,
  orphanServiceConnections,
  type McpServiceCheck,
  type ServiceProviderView,
} from "@/lib/external-services/service-view"
import { detectHostProfile } from "@/lib/platform/capabilities"
import {
  getRuntimeTargetContextRevision,
  subscribeRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"

const EMPTY_DATA = { connections: [] as ServiceConnection[], servers: new Map<string, McpServer>() }
const idle = () => () => {}
const listeners = new Set<() => void>()
let checks = new Map<string, McpServiceCheck>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function publish(key: string, result?: McpServiceCheck) {
  const next = new Map(checks)
  if (result) next.set(key, result)
  else next.delete(key)
  checks = next
  for (const notify of listeners) notify()
}

async function loadServices(revision: number) {
  try {
    const connections = await listServiceConnections()
    const ids = connections.flatMap((row) =>
      row.providerRef.kind === "mcp" ? [row.providerRef.serverId] : []
    )
    const servers = new Map<string, McpServer>()
    if (ids.length) {
      const rows = await getDb().mcpServers.bulkGet(ids)
      for (const server of rows) if (server) servers.set(server.id, server)
    }
    return { revision, connections, servers, error: null }
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "DatabaseClosedError" || error.name === "AbortError")
    )
      throw error
    return { revision, ...EMPTY_DATA, error }
  }
}

async function testServer(
  server: McpServer,
  connection: ServiceConnection,
  signal: AbortSignal,
  revision: number
): Promise<McpServiceCheck> {
  const [{ discoverMcpServerViaSidecar }, { projectManagedMcpCapabilities }] = await Promise.all([
    import("@/lib/mcp/discovery"),
    import("@/lib/external-services/providers/mcp"),
  ])
  signal.throwIfAborted()
  const result = await discoverMcpServerViaSidecar(server, signal)
  signal.throwIfAborted()
  const current = await getServiceConnection(connection.id)
  signal.throwIfAborted()
  if (
    revision !== getRuntimeTargetContextRevision() ||
    current?.updatedAt !== connection.updatedAt ||
    !matchesActiveMcpConnection(server, current)
  )
    return { state: "failed" }
  const owner = server.managedBy!
  const registered = projectManagedMcpCapabilities(
    server,
    result.ok ? result : { tools: [], resources: [], prompts: [] }
  )
  if (!result.ok || !registered) return { state: "failed" }
  const count = listExternalCapabilities({
    pluginId: owner.pluginId,
    serviceId: owner.serviceId,
    providerId: owner.providerId,
  }).filter((entry) => entry.kind !== "ui").length
  return count ? { state: "verified", count } : { state: "empty" }
}

type Gateway = NonNullable<ServiceProviderView["mcp"]>["gateway"]

export function useServiceViews(active: boolean, currentGateway?: Gateway) {
  const catalogRevision = useSyncExternalStore(
    active ? subscribeExternalServiceCatalog : idle,
    getExternalServiceCatalogRevision,
    getExternalServiceCatalogRevision
  )
  const revision = useSyncExternalStore(
    active ? subscribeRuntimeTargetContext : idle,
    getRuntimeTargetContextRevision,
    getRuntimeTargetContextRevision
  )
  const results = useSyncExternalStore(
    active ? subscribe : idle,
    () => checks,
    () => checks
  )
  const data = useLiveQuery(() => (active ? loadServices(revision) : null), [active, revision])
  const current = active && data?.revision === revision ? data : undefined
  const { connections, servers } = current ?? EMPTY_DATA
  const services = useMemo(() => {
    void catalogRevision
    return active ? listExternalServices() : []
  }, [active, catalogRevision])
  const gateway =
    currentGateway ?? (active && detectHostProfile() === "desktop" ? "local" : "missing")
  const serviceViews = useMemo(
    () => buildServiceViews(services, connections, { gateway, revision, servers, checks: results }),
    [services, connections, gateway, revision, servers, results]
  )
  const orphans = useMemo(
    () => orphanServiceConnections(services, connections),
    [services, connections]
  )
  const pending = useRef(new Map<string, AbortController>())
  useEffect(() => {
    if (!current || current.error || results.size === 0) return
    const valid = new Set(
      serviceViews.flatMap((view) => view.providers.map((provider) => provider.mcp?.testKey))
    )
    for (const key of results.keys()) {
      if (valid.has(key)) continue
      pending.current.get(key)?.abort()
      pending.current.delete(key)
      publish(key)
    }
  }, [current, serviceViews, results])
  useEffect(() => {
    const requests = pending.current
    return () => {
      for (const [key, controller] of requests) {
        controller.abort()
        publish(key)
      }
      requests.clear()
    }
  }, [revision, active])

  const testProvider = async (provider: ServiceProviderView) => {
    const key = provider.mcp?.testKey
    const connection = provider.connection
    const ref = connection?.providerRef
    if (
      !key ||
      !connection ||
      ref?.kind !== "mcp" ||
      checks.get(key)?.state === "checking" ||
      revision !== getRuntimeTargetContextRevision()
    )
      return
    const server = servers.get(ref.serverId)!
    const controller = new AbortController()
    pending.current.set(key, controller)
    publish(key, { state: "checking" })
    try {
      const result = await testServer(server, connection, controller.signal, revision)
      if (!controller.signal.aborted) publish(key, result)
    } catch {
      if (!controller.signal.aborted) publish(key, { state: "failed" })
    } finally {
      if (pending.current.get(key) === controller) pending.current.delete(key)
    }
  }
  const toggleConnection = async (connection: ServiceConnection) => {
    const pause = connection.status !== "suspended"
    const mcp =
      pause && connection.providerRef.kind === "mcp"
        ? await import("@/lib/external-services/providers/mcp")
        : null
    if (revision !== getRuntimeTargetContextRevision()) return
    const current = await updateServiceConnectionStatus(
      connection.id,
      pause ? "suspended" : "resume"
    )
    if (mcp && revision === getRuntimeTargetContextRevision())
      await mcp.withdrawManagedMcpCapabilities(current)
  }

  return {
    serviceViews,
    orphans,
    toggleConnection,
    testProvider,
    loading: active && !current,
    error: current?.error ?? null,
  }
}
