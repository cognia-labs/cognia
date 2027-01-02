import type { McpServer } from "@cognia/agent-config-types"
import type {
  ServiceConnection,
  ServiceConnectionStatus,
} from "@cognia/plugin-contract/types/external-service"

export function serviceSuspension(row: ServiceConnection) {
  if (row.status !== "suspended") return
  if (row.suspendedBy) return row.suspendedBy
  return row.providerRef.kind === "integration" && row.suspendedFromStatus === undefined
    ? "account"
    : "user"
}

export function canToggleServiceConnection(row: ServiceConnection): boolean {
  const source = serviceSuspension(row)
  return source !== "plugin" && source !== "account"
}

export function restoredServiceStatus(row: ServiceConnection): ServiceConnectionStatus {
  return (
    row.suspendedFromStatus ?? (row.providerRef.kind === "integration" ? "suspended" : "pending")
  )
}

export function projectServiceConnection(
  current: ServiceConnection | undefined,
  incoming: ServiceConnection
): ServiceConnection {
  const source = current && serviceSuspension(current)
  if (!source || source === "account") return incoming
  if (source === "plugin" && serviceSuspension(incoming) === "account") return incoming
  return {
    ...incoming,
    status: "suspended",
    suspendedBy: source,
    suspendedFromStatus:
      incoming.status === "suspended" ? incoming.suspendedFromStatus : incoming.status,
  }
}

/**
 * Why a plugin-managed MCP server may not be used, whatever its own switch and
 * trust say. Every entry point reads this one answer: chats, tests, other
 * apps' configs and both settings pages.
 *
 * - `paused` the user paused the service
 * - `plugin-off` the plugin that provides it is off
 * - `vendor-pending` the vendor does not admit Cognia yet; no review changes that
 * - `needs-auth` the service wants a new sign-in
 * - `unavailable` no connection of this service points at this server
 */
export type ManagedMcpHold =
  "paused" | "plugin-off" | "vendor-pending" | "needs-auth" | "unavailable"

export function managedMcpHold(
  server: Pick<McpServer, "id" | "managedBy">,
  connection: ServiceConnection | undefined
): ManagedMcpHold | null {
  const owner = server.managedBy
  if (!owner) return null
  if (
    connection?.providerRef.kind !== "mcp" ||
    connection.providerRef.serverId !== server.id ||
    connection.pluginId !== owner.pluginId ||
    connection.serviceId !== owner.serviceId ||
    connection.providerId !== owner.providerId ||
    connection.providerFingerprint !== owner.specFingerprint
  )
    return "unavailable"
  if (connection.status === "suspended")
    return serviceSuspension(connection) === "plugin" ? "plugin-off" : "paused"
  if (connection.status === "blocked") return "vendor-pending"
  return connection.status === "needs-auth" ? "needs-auth" : null
}
