/**
 * What the engine remembers about the remote on a ref's `meta`, beside the
 * provider's own entries.
 *
 * `observed:<field>` is the remote's last seen assignee or cycle. Those two
 * can hold local values the remote has no word for (an agent, a local cycle),
 * so "the sides differ" does not mean "someone changed it": only a remote
 * value that moved away from the observed one does.
 *
 * `pendingInbound` lists remote changes the board refused to take (a delivery
 * still waits for acceptance, a run owns the status, a milestone is unknown
 * here). Every later sync reads those items again and judges them afresh.
 */

import type { IssueExternalRef, IssueSyncField } from "@cognia/plugin-contract/types/issues/index"
import { ISSUE_SYNC_FIELDS } from "@cognia/plugin-contract/types/issues/index"

type RefMeta = NonNullable<IssueExternalRef["meta"]>

const OBSERVED_FIELDS = ["assignee", "cycle"] as const
export type ObservedField = (typeof OBSERVED_FIELDS)[number]

export function isObservedField(field: IssueSyncField): field is ObservedField {
  return (OBSERVED_FIELDS as readonly string[]).includes(field)
}

const observedKey = (field: ObservedField) => `observed:${field}`

/** The remote value last seen for `field`, `undefined` when none was recorded. */
export function observedRemote(
  ref: Pick<IssueExternalRef, "meta"> | undefined,
  field: ObservedField
): string | null | undefined {
  const value = ref?.meta?.[observedKey(field)]
  return value === undefined ? undefined : String(value) || null
}

export function observedMeta(values: Partial<Record<ObservedField, string | null>>): RefMeta {
  const meta: RefMeta = {}
  for (const field of OBSERVED_FIELDS) {
    const value = values[field]
    if (value !== undefined) meta[observedKey(field)] = value ?? ""
  }
  return meta
}

export const PENDING_INBOUND_META = "pendingInbound"

export interface PendingInbound {
  field: IssueSyncField
  /** What the remote says, for the person to read. Never applied from here. */
  value: string | null
  /** Why the board refused it (`RemoteFieldRefusal`). */
  reason: string
  /** When it was first refused. */
  since: number
}

export function pendingInboundOf(
  ref: Pick<IssueExternalRef, "meta"> | undefined
): PendingInbound[] {
  const raw = ref?.meta?.[PENDING_INBOUND_META]
  if (typeof raw !== "string") return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (entry): entry is PendingInbound =>
        Boolean(entry) &&
        typeof entry === "object" &&
        (ISSUE_SYNC_FIELDS as readonly unknown[]).includes((entry as PendingInbound).field) &&
        typeof (entry as PendingInbound).reason === "string" &&
        typeof (entry as PendingInbound).since === "number"
    )
  } catch {
    return []
  }
}

/** `meta` with the list replaced; an empty list drops the key. */
export function withPendingInbound(
  meta: IssueExternalRef["meta"],
  entries: readonly PendingInbound[]
): RefMeta {
  const next: RefMeta = { ...(meta ?? {}) }
  if (entries.length === 0) delete next[PENDING_INBOUND_META]
  else next[PENDING_INBOUND_META] = JSON.stringify(entries)
  return next
}
