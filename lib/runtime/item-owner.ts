/** Common persisted and wire representation of per-item ownership (ADR-0224). */
import type {
  ItemOwner,
  ItemOwnerRemoteHost,
} from "@cognia/plugin-contract/types/placement/item-owner"

/** True when the item was moved to a paired host and this row is its placeholder. */
export function isOwnedElsewhere(
  owner: ItemOwner | undefined | null
): owner is ItemOwnerRemoteHost {
  return owner?.kind === "remote-host"
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/**
 * Validate an owner read from storage or the wire.
 *
 * A malformed owner is dropped rather than trusted: read as "nobody pinned
 * it", the item falls back to the pre-ADR-0224 behaviour, whereas a
 * half-parsed `remote-host` could strand it with no host to take it back from.
 */
export function parseItemOwner(value: unknown): ItemOwner | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  if (record.kind === "this-device") {
    if (record.reason !== "manual" && record.reason !== "machine-bound") return undefined
    if (!isTimestamp(record.pinnedAt)) return undefined
    return { kind: "this-device", reason: record.reason, pinnedAt: record.pinnedAt }
  }
  if (record.kind === "remote-host") {
    if (
      !isNonEmptyString(record.hostId) ||
      !isNonEmptyString(record.hostLabel) ||
      !isNonEmptyString(record.remoteItemId) ||
      !isNonEmptyString(record.operationId) ||
      !isTimestamp(record.movedAt)
    ) {
      return undefined
    }
    return {
      kind: "remote-host",
      hostId: record.hostId,
      hostLabel: record.hostLabel,
      remoteItemId: record.remoteItemId,
      operationId: record.operationId,
      movedAt: record.movedAt,
    }
  }
  return undefined
}

/** Scheduler rows keep the validated owner as serialized JSON. */
export function parseStoredItemOwner(serialized: string | undefined): ItemOwner | undefined {
  if (!serialized) return undefined
  try {
    return parseItemOwner(JSON.parse(serialized))
  } catch {
    return undefined
  }
}
