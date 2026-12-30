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
