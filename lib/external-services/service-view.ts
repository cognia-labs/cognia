/**
 * One row per service/account instance, with its providers and connection state merged.
 *
 * The settings section used to render two disjoint lists and, between them,
 * lose the only thing a user came to do. "Available services" filtered out any
 * service that already had a connection row, and
 * `reconcilePluginExternalServiceConnections` creates one connection per MCP
 * provider the moment the owning plugin is enabled. So a bundled service like
 * Figma was never "available": it appeared only in the connections list, as
 * two rows reading "Figma Remote / pending" whose sole control was Pause.
 * Nothing said what "pending" was waiting for, and nothing led to the managed
 * MCP server that was sitting there disabled and unreviewed.
 *
 * That server is disabled and untrusted ON PURPOSE (see `lifecycle.ts`, and
 * `reviewMcpServer`, which records trust without enabling anything). The fix
 * is therefore not a one-click Connect button. It is to say what the state is
 * and hand the user the review, which already exists in the MCP section.
 *
 * Shape follows the pattern the industry has converged on: one entry per
 * service, and the choice of HOW to connect (remote MCP, local MCP, browser
 * profile) is a child of it rather than a sibling in a flat list.
 *
 * Pure, so the section can render from it and tests can drive every state
 * without a database.
 */

import type {
  ExternalServiceSurface,
  ServiceConnection,
  ServiceConnectionStatus,
} from "@cognia/plugin-contract/types/external-service"
import type {
  PluginServiceDef,
  ServiceProviderAvailability,
  ServiceProviderKind,
} from "@cognia/plugin-contract/types/plugin/plugin-service"
import type { McpServer } from "@cognia/agent-config-types"
import { fingerprintMcpDefinition } from "@/lib/mcp/server-definition"
import type { RegisteredExternalService } from "./catalog"

/** `not-connected` is not a `ServiceConnectionStatus`: no row exists yet. */
export type ServiceProviderState = ServiceConnectionStatus | "not-connected"

/**
 * The one thing this provider is waiting on. Rendered as the row's primary
 * button, so a state with nothing to do must say so rather than borrow an
 * action from a neighbouring state.
 */
export type ServiceProviderAction =
  /**
   * A managed MCP server exists but has not been reviewed. This is the state
   * every bundled MCP service starts in.
   */
  | { kind: "review"; serverId: string }
  /** Reviewed and in use. The row leads to its server for tools and logs. */
  | { kind: "manage"; serverId: string }
  /** The user paused it here. */
  | { kind: "resume" }
  /**
   * The vendor has not admitted us yet (`availability: "vendor-pending"`).
   * Terminal from the user's side, and saying so beats a button that fails.
   */
  | { kind: "blocked-upstream" }
  /** Nothing has been provisioned and nothing here can provision it. */
  | { kind: "none" }

export type McpServiceCheck =
  { state: "checking" | "failed" | "empty" } | { state: "verified"; count: number }

interface McpServiceRuntime {
  gateway: "local" | "paired" | "missing"
  revision: number
  servers: ReadonlyMap<string, McpServer>
  checks: ReadonlyMap<string, McpServiceCheck>
}

interface McpReadiness {
  gateway: McpServiceRuntime["gateway"]
  state: McpServiceCheck["state"] | "untested" | "desktop" | "blocked" | "review"
  testKey?: string
  count?: number
}

function mcpReadiness(
  runtime: McpServiceRuntime,
  availability: ServiceProviderAvailability,
  connection: ServiceConnection | null
): McpReadiness {
  const { gateway } = runtime
  if (
    availability === "vendor-pending" ||
    connection?.status === "suspended" ||
    connection?.status === "blocked"
  )
    return { gateway, state: "blocked" }
  if (gateway !== "local") return { gateway, state: "desktop" }
  if (connection?.providerRef.kind !== "mcp") return { gateway, state: "review" }

  const server = runtime.servers.get(connection.providerRef.serverId)
  const owner = server?.managedBy
  if (
    !server?.enabled ||
    server.trust?.state !== "trusted" ||
    !owner ||
    owner.pluginId !== connection.pluginId ||
    owner.serviceId !== connection.serviceId ||
    owner.providerId !== connection.providerId ||
    owner.specFingerprint !== connection.providerFingerprint ||
    connection.status === "needs-auth"
  )
    return { gateway, state: "review" }

  const testKey = JSON.stringify([
    runtime.revision,
    connection.id,
    connection.updatedAt,
    connection.providerFingerprint,
    server.id,
    server.revision,
    server.credentialVersion,
    fingerprintMcpDefinition(server),
  ])
  const result = runtime.checks.get(testKey)
  return { gateway, testKey, ...(result ?? { state: "untested" as const }) }
}

export interface ServiceProviderView {
  providerId: string
  kind: ServiceProviderKind
  availability: ServiceProviderAvailability
  surfaces: readonly ExternalServiceSurface[]
  /** Ordering hint from the manifest. Higher runs first. */
  priority: number
  connection: ServiceConnection | null
  state: ServiceProviderState
  action: ServiceProviderAction
  mcp?: McpReadiness
}

export interface ServiceView {
  /** Stable service id, qualified by Host connection ref or account id when backed by an account. */
  key: string
  pluginId: string
  serviceId: string
  label: string
  description?: string
  icon?: string
  skillIds: readonly string[]
  providers: readonly ServiceProviderView[]
  /**
   * Whether ANY provider of this service is usable right now. Drives the card
   * badge, because "Figma is connected" is true as soon as one of its two
   * interchangeable providers is.
   */
  connected: boolean
  /** True when at least one provider is waiting on a review. */
  awaitingReview: boolean
}

function connectionKey(pluginId: string, serviceId: string, providerId: string): string {
  return `${pluginId} ${serviceId} ${providerId}`
}

function resolveAction(
  availability: ServiceProviderAvailability,
  connection: ServiceConnection | null,
  mcp?: McpReadiness
): ServiceProviderAction {
  if (availability === "vendor-pending") return { kind: "blocked-upstream" }
  if (!connection) return { kind: "none" }
  if (connection.status === "suspended") return { kind: "resume" }
  if (connection.providerRef.kind === "mcp") {
    const serverId = connection.providerRef.serverId
    if (mcp?.state === "desktop" || mcp?.state === "blocked") return { kind: "none" }
    if (mcp?.testKey) return { kind: "manage", serverId }
    return mcp?.state === "review" ||
      connection.status === "pending" ||
      connection.status === "needs-auth"
      ? { kind: "review", serverId }
      : { kind: "manage", serverId }
  }
  return { kind: "none" }
}

/**
 * Merge the catalog with the connection rows.
 *
 * Services keep manifest order. Providers sort by descending priority, which
 * is the order the router would try them in, so the list reads as the
 * fallback chain it actually is.
 */
export function buildServiceViews(
  services: readonly RegisteredExternalService[],
  connections: readonly ServiceConnection[],
  runtime?: McpServiceRuntime
): ServiceView[] {
  return services.flatMap(({ pluginId, definition }) => {
    const rows = connections.filter(
      (row) =>
        row.pluginId === pluginId &&
        row.serviceId === definition.id &&
        definition.providers.some((provider) => provider.id === row.providerId)
    )
    const instance = (row: ServiceConnection): string | undefined => {
      const ref = row.providerRef
      if (ref.kind === "integration")
        return ref.authConnectionRef
          ? `connection:${encodeURIComponent(ref.authConnectionRef)}`
          : `account:${encodeURIComponent(ref.accountId)}`
      if (ref.kind === "openapi") return `account:${encodeURIComponent(ref.accountId)}`
      return undefined
    }
    const instances = [...new Set(rows.map(instance).filter((id) => id !== undefined))].sort()
    const groups: Array<string | undefined> = instances.length ? instances : [undefined]
    if (
      instances.length &&
      definition.providers.some(
        (provider) => provider.kind !== "integration" && provider.kind !== "openapi"
      )
    )
      groups.unshift(undefined)

    return groups.map((id) => {
      const groupRows = rows.filter((row) => instance(row) === id)
      const providers = [...definition.providers]
        .filter(
          (provider) =>
            !instances.length ||
            (id === undefined
              ? provider.kind !== "integration" && provider.kind !== "openapi"
              : groupRows.some((row) => row.providerId === provider.id))
        )
        .sort((a, b) => b.priority - a.priority)
        .map<ServiceProviderView>((provider) => {
          const connection = groupRows.find((row) => row.providerId === provider.id) ?? null
          const availability = provider.availability ?? "supported"
          const mcp =
            provider.kind === "mcp" && runtime
              ? mcpReadiness(runtime, availability, connection)
              : undefined
          let state: ServiceProviderState = connection?.status ?? "not-connected"
          if (connection && availability === "vendor-pending") state = "blocked"
          else if (mcp?.state === "verified") state = "connected"
          else if (mcp?.state === "failed" || mcp?.state === "empty") state = "degraded"
          else if (mcp && state === "connected") state = "pending"
          return {
            providerId: provider.id,
            kind: provider.kind,
            availability,
            surfaces: provider.surfaces,
            priority: provider.priority,
            connection,
            state,
            mcp,
            action: resolveAction(availability, connection, mcp),
          }
        })
      return {
        key: `${pluginId}:${definition.id}${id === undefined ? "" : `:${id}`}`,
        pluginId,
        serviceId: definition.id,
        label: definition.label,
        description: definition.description,
        icon: definition.icon,
        skillIds: definition.skillIds ?? [],
        providers,
        connected: providers.some((provider) => provider.state === "connected"),
        awaitingReview: providers.some((provider) => provider.action.kind === "review"),
      } satisfies ServiceView
    })
  })
}

/**
 * Connections with no catalog service behind them.
 *
 * A website the user connected by hand has no `PluginServiceDef`, so it would
 * vanish from a purely catalog-driven render. Anything whose owning plugin was
 * uninstalled while its rows survived lands here too, which is the only place
 * it can be seen and cleaned up.
 */
export function orphanServiceConnections(
  services: readonly RegisteredExternalService[],
  connections: readonly ServiceConnection[]
): ServiceConnection[] {
  const known = new Set<string>()
  for (const { pluginId, definition } of services) {
    for (const provider of definition.providers) {
      known.add(connectionKey(pluginId, definition.id, provider.id))
    }
  }
  return connections.filter(
    (connection) =>
      !connection.pluginId ||
      !known.has(connectionKey(connection.pluginId, connection.serviceId, connection.providerId))
  )
}

/** Re-exported so the section imports one module rather than three. */
export type { PluginServiceDef }
