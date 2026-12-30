/**
 * CRUD layer for the `adapterInstances` Dexie table (schema v18).
 *
 * One row per configured adapter instance (one Telegram bot, one Discord
 * guild connection, etc.). Rows are keyed by a generated id; the `type`
 * and `enabled` columns are indexed for the bus boot list.
 */

import type { AdapterCredentialLane, AdapterInstanceRow } from "./connector-types"
import type { PlatformKind } from "@cognia/plugin-contract/types/connectors/platform-kind"
import { captureDatabaseScope, getDb } from "./schema"
import { recordTombstones } from "./tombstones"
import { assertRunsHere, isOwnedElsewhere } from "@/lib/placement/ownership"
import { hostAdapterInstanceWriter as hostWriter } from "./adapter-instance-remote-writer"
import type { ItemOwner } from "@cognia/plugin-contract/types/placement/item-owner"
import {
  validateOutboundRecipientGrants,
  type OutboundRecipientGrant,
} from "@cognia/agent-config-types/action-review"
import type {
  AdapterInstanceInput,
  AdapterInstancePatch,
} from "@cognia/plugin-contract/lib/db/adapter-instances"
export type {
  AdapterInstanceInput,
  AdapterInstancePatch,
} from "@cognia/plugin-contract/lib/db/adapter-instances"

function newId(): string {
  return "cai_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

export async function createAdapterInstance(
  input: AdapterInstanceInput,
  options: {
    /**
     * Keep an id the instance already has elsewhere. Only an instance moved
     * from another device (ADR-0224) passes one: its keychain entries, Bot
     * bindings and webhook path are all keyed on it.
     */
    id?: string
  } = {}
): Promise<AdapterInstanceRow> {
  const now = Date.now()
  // A copy made from a placeholder row must not arrive as a placeholder, and
  // a recipient list is a person's later edit, never part of a create.
  const {
    owner: _owner,
    outboundRecipients: _recipients,
    credentialLane: _lane,
    offPeriod: _offPeriod,
    ...fields
  } = input as AdapterInstanceInput & {
    owner?: ItemOwner
    outboundRecipients?: unknown
    credentialLane?: unknown
    offPeriod?: unknown
  }
  const row: AdapterInstanceRow = {
    id: options.id ?? newId(),
    ...fields,
    // Never inherit "may send binaries to a cloud model" implicitly.
    mediaModelPolicy: input.mediaModelPolicy ?? "local_extract_only",
    createdAt: now,
    updatedAt: now,
  }
  const host = hostWriter()
  if (host) {
    const stored: AdapterInstanceRow = { ...row, ...(await host.create(row)) }
    await getDb().adapterInstances.put(stored)
    return stored
  }
  await getDb().adapterInstances.add(row)
  return row
}

export async function getAdapterInstance(id: string): Promise<AdapterInstanceRow | undefined> {
  return getDb().adapterInstances.get(id)
}

export async function listAdapterInstances(): Promise<AdapterInstanceRow[]> {
  return getDb().adapterInstances.orderBy("displayName").toArray()
}

export async function listEnabledAdapterInstances(): Promise<AdapterInstanceRow[]> {
  return getDb()
    .adapterInstances.filter((r) => r.enabled)
    .toArray()
}

export async function listAdapterInstancesByType(
  type: PlatformKind
): Promise<AdapterInstanceRow[]> {
  return getDb().adapterInstances.where("type").equals(type).toArray()
}

/** Whether a patch key writes the recipient list: the field, or a key path into it. */
function writesRecipientList(key: string): boolean {
  return key === "outboundRecipients" || key.startsWith("outboundRecipients.")
}

/** Whether a patch key writes a field only a person's own edit may set. */
function writesPersonOnlyField(key: string): boolean {
  return writesRecipientList(key) || key === "credentialLane" || /^offPeriod(\.|$)/.test(key)
}

/**
 * Turning a connection off holds everything it still has. Turning it on again
 * leaves that waiting: the person decides through {@link turnOnAdapterInstance},
 * and whoever else flips the switch (a plugin, an agent) decides nothing.
 */
function withOffPeriod(
  row: AdapterInstanceRow | undefined,
  patch: AdapterInstancePatch,
  now: number
): Partial<AdapterInstanceRow> {
  if (!row || patch.enabled === undefined || patch.enabled === row.enabled) return patch
  if (!row.offPeriod && patch.enabled) return patch
  const { recordUntil } = row.offPeriod ?? {}
  return {
    ...patch,
    offPeriod: {
      ...(patch.enabled ? { until: now } : {}),
      ...(recordUntil !== undefined ? { recordUntil } : {}),
    },
  }
}

/** Write a patch to the row as it is now. Call inside a transaction on the table. */
async function applyPatch(id: string, patch: AdapterInstancePatch): Promise<number> {
  const { adapterInstances } = getDb()
  const now = Date.now()
  const row = await adapterInstances.get(id)
  return adapterInstances.update(id, { ...withOffPeriod(row, patch, now), updatedAt: now })
}

/**
 * The recipient list has its own writer ({@link setAdapterOutboundRecipients}).
 * The type keeps it out of a patch; a caller that casts past it (a plugin's
 * `updateInstance` writes whatever it is handed) is not a person either.
 * Dexie's `update` also takes key paths (`"outboundRecipients.0"`), so those
 * are dropped too.
 */
function withoutRecipientList(patch: AdapterInstancePatch): AdapterInstancePatch {
  if (!Object.keys(patch).some(writesPersonOnlyField)) return patch
  return Object.fromEntries(
    Object.entries(patch).filter(([key]) => !writesPersonOnlyField(key))
  ) as AdapterInstancePatch
}

export async function updateAdapterInstance(
  id: string,
  rawPatch: AdapterInstancePatch
): Promise<void> {
  const patch = withoutRecipientList(rawPatch)
  const db = getDb()
  const host = hostWriter()
  if (host) {
    await host.configure(id, patch)
    await db.transaction("rw", db.adapterInstances, () => applyPatch(id, patch))
    return
  }
  await db.transaction("rw", db.adapterInstances, async () => {
    await assertInstanceRunsHere(id)
    await applyPatch(id, patch)
  })
}

/** What becomes of the messages and replies a connection has from the time it was off. */
export type OffPeriodChoice = "continue" | "record"

/**
 * Turn a connection on and say what becomes of what it still has from the time
 * it was off: `continue` works through it, `record` keeps it in the
 * conversations and answers none of it. On a connection that is on already,
 * decides what turning it on left undecided, and changes nothing once that is
 * decided. Only a person's own action calls this.
 */
export async function turnOnAdapterInstance(id: string, backlog: OffPeriodChoice): Promise<void> {
  const db = getDb()
  const host = hostWriter()
  if (host) await host.turnOn(id, backlog)
  await db.transaction("rw", db.adapterInstances, db.connectorAudit, async () => {
    if (!host) await assertInstanceRunsHere(id)
    const row = await db.adapterInstances.get(id)
    if (!row) throw new Error(`Adapter instance not found: ${id}`)
    if (row.enabled && row.offPeriod?.until === undefined) return
    const now = Date.now()
    const until = (row.enabled ? row.offPeriod?.until : undefined) ?? now
    const recordUntil = backlog === "record" ? until : row.offPeriod?.recordUntil
    await db.adapterInstances.update(id, {
      enabled: true,
      offPeriod: {
        ...(backlog === "continue" ? { continuedAt: now } : {}),
        ...(recordUntil !== undefined ? { recordUntil } : {}),
      },
      updatedAt: now,
    })
    // The Host writes the audit breadcrumb with the change it applies.
    if (host) return
    await db.connectorAudit.add({
      id: crypto.randomUUID(),
      adapterId: id,
      kind: "adapter.config_changed",
      at: now,
      fields: {
        scope: "adapter",
        section: "connection",
        changedKeys: ["enabled", "offPeriod"],
        source: "settings",
        backlog,
      },
    })
  })
}

/**
 * A placeholder records where its instance went (ADR-0224). An edit here would
 * not reach the host, and enabling it would answer the same chats twice.
 */
async function assertInstanceRunsHere(id: string): Promise<void> {
  const row = await getDb().adapterInstances.get(id)
  if (row) assertRunsHere("connector-instance", row.owner)
}

/**
 * Record which machine runs an instance (ADR-0224). The one writer of
 * `owner`; the edit paths refuse a placeholder, so this is also the only way
 * out of one.
 *
 * Moving it to a paired host fences the local row: `enabled: false`, which
 * the live runtime's reconcile turns into a stop. Clearing the owner or
 * pinning it here (take-back, manual pin) restores `options.enabled`.
 */
export async function setAdapterInstanceOwner(
  id: string,
  owner: ItemOwner | undefined,
  options: { enabled?: boolean } = {}
): Promise<AdapterInstanceRow | undefined> {
  const db = getDb()
  return db.transaction("rw", db.adapterInstances, async () => {
    const existing = await db.adapterInstances.get(id)
    if (!existing) return undefined
    if (
      isOwnedElsewhere(owner) &&
      isOwnedElsewhere(existing.owner) &&
      existing.owner.operationId !== owner.operationId
    ) {
      throw new Error(
        `ownership_conflict: connector ${id} is already owned by ${existing.owner.hostLabel} (${existing.owner.operationId})`
      )
    }
    const next: AdapterInstanceRow = {
      ...existing,
      enabled: isOwnedElsewhere(owner) ? false : (options.enabled ?? existing.enabled),
      updatedAt: Date.now(),
    }
    if (owner) next.owner = owner
    else delete next.owner
    await db.adapterInstances.put(next)
    return next
  })
}

export type AdapterConfigSection =
  | "connection"
  | "behavior"
  /** The inbound trigger policy — when this bot answers and when it stays quiet. */
  | "trigger"
  | "responder"
  | "permissions"
  | "delivery"
  | "platform"
  | "promotion"
  /** The recipients unattended deliveries may reach (ADR-0239). */
  | "outboundRecipients"
  /** Whose credentials its turns use (ADR-0243). */
  | "credentialLane"

export type AdapterConfigSource =
  | "settings"
  | "settings.adapter.behavior"
  | "settings.adapter.trigger"
  | "settings.adapter.permissions"
  | "settings.adapter.responder"
  | "settings.adapter.sla-escalation"
  | "conversation-promotion"
  | "mobile"
  /** Another device of the account configuring this host's instance (ADR-0224). */
  | "paired-device"

/** Atomically persist one settings section and its redaction-safe audit breadcrumb. */
export async function updateAdapterConfigSection(
  id: string,
  section: AdapterConfigSection,
  sectionPatch: AdapterInstancePatch & Pick<Partial<AdapterInstanceRow>, "outboundRecipients">,
  source: AdapterConfigSource = "settings"
): Promise<void> {
  // Only the recipient section carries the recipient list.
  const patch = section === "outboundRecipients" ? sectionPatch : withoutRecipientList(sectionPatch)
  const db = getDb()
  const changedKeys = Object.keys(patch).sort()
  if (changedKeys.length === 0) return
  const host = hostWriter()
  if (host) {
    // The Host writes the audit breadcrumb with the change it applies.
    await host.configure(id, patch)
    await db.transaction("rw", db.adapterInstances, () => applyPatch(id, patch))
    return
  }
  await db.transaction("rw", db.adapterInstances, db.connectorAudit, async () => {
    await assertInstanceRunsHere(id)
    const updated = await applyPatch(id, patch)
    if (updated === 0) throw new Error(`Adapter instance not found: ${id}`)
    await db.connectorAudit.add({
      id: crypto.randomUUID(),
      adapterId: id,
      kind: "adapter.config_changed",
      at: Date.now(),
      fields: { scope: "adapter", section, changedKeys, source },
    })
  })
}

/**
 * Replace the recipients any unattended delivery through this bot account may
 * reach (ADR-0239): the instance's `policy` grant. Called from a person's edit
 * in the connection settings, or from the host applying a paired device's edit
 * under the admin lease a person minted. An empty list grants nobody.
 */
export async function setAdapterOutboundRecipients(
  id: string,
  recipients: readonly OutboundRecipientGrant[],
  source: AdapterConfigSource = "settings"
): Promise<void> {
  const errors = validateOutboundRecipientGrants(recipients)
  if (errors.length > 0) throw new Error(`Invalid outbound recipients: ${errors.join("; ")}`)
  for (const grant of recipients) {
    if (grant.recipient.channel !== id)
      throw new Error(
        `Invalid outbound recipients: ${grant.recipient.recipient} is not reached through ${id}`
      )
  }
  // An empty list, not a removed field: a paired device's edit reaches the
  // host as a patch, and a patch cannot carry "remove this key".
  await updateAdapterConfigSection(
    id,
    "outboundRecipients",
    { outboundRecipients: recipients.map((grant) => ({ ...grant })) },
    source
  )
}

/**
 * Set whose credentials this bot account's turns use (ADR-0243 §3). Only a
 * person's edit in this Host's connection settings calls it: a paired device
 * cannot (the lane decides whose authorization a turn may use, so it is not
 * a remote configuration), and runs already admitted keep the lane they
 * recorded.
 */
export async function setAdapterCredentialLane(
  id: string,
  lane: AdapterCredentialLane
): Promise<void> {
  if (hostWriter()) throw new Error("credential_lane_host_only")
  const db = getDb()
  await db.transaction("rw", db.adapterInstances, db.connectorAudit, async () => {
    await assertInstanceRunsHere(id)
    const updated = await db.adapterInstances.update(id, {
      credentialLane: lane,
      updatedAt: Date.now(),
    })
    if (updated === 0) throw new Error(`Adapter instance not found: ${id}`)
    await db.connectorAudit.add({
      id: crypto.randomUUID(),
      adapterId: id,
      kind: "adapter.config_changed",
      at: Date.now(),
      fields: {
        scope: "adapter",
        section: "credentialLane",
        changedKeys: ["credentialLane"],
        source: "settings",
      },
    })
  })
}

/**
 * Atomically merge adapter settings against the latest stored row.
 *
 * Settings cards often issue several fire-and-forget field updates before a
 * live query rerenders. Reading outside the transaction would let each update
 * merge against the same stale snapshot and silently discard its siblings.
 */
export async function patchAdapterInstanceSettings(
  id: string,
  patch: Record<string, unknown>
): Promise<void> {
  const db = getDb()
  const host = hostWriter()
  if (host) {
    // Merged against the mirror, the freshest copy this shell has; the Host
    // replaces `settings` whole.
    const current = await db.adapterInstances.get(id)
    if (!current) return
    const settings = { ...(current.settings ?? {}), ...patch }
    await host.configure(id, { settings })
    await db.adapterInstances.update(id, { settings, updatedAt: Date.now() })
    return
  }
  await db.transaction("rw", db.adapterInstances, async () => {
    const current = await db.adapterInstances.get(id)
    if (!current) return
    assertRunsHere("connector-instance", current.owner)
    await db.adapterInstances.update(id, {
      settings: { ...(current.settings ?? {}), ...patch },
      updatedAt: Date.now(),
    })
  })
}

/** Only the owning runtime may CAS its progress against the row it polled. */
export async function commitWechatPersonalCheckpoint(
  id: string,
  expected: AdapterInstanceRow,
  next: Record<string, unknown>,
  isCurrent: () => boolean
): Promise<boolean> {
  // A paired shell's mirror is not authoritative and must never replace a
  // host's whole settings object to report local runtime progress.
  if (hostWriter()) return false
  const db = getDb()
  const superseded = new Error("checkpoint_superseded")
  return db
    .transaction("rw", db.adapterInstances, async () => {
      const current = await db.adapterInstances.get(id)
      if (!current || current.type !== "wechat-personal" || !current.enabled) return false
      const scope = (row: AdapterInstanceRow) => [
        row.createdAt,
        row.type,
        row.enabled,
        row.owner,
        row.credentialsRef,
        row.settings?.baseUrl,
        row.settings?.accountId,
        row.settings?.ilinkCheckpoint,
      ]
      if (JSON.stringify(scope(current)) !== JSON.stringify(scope(expected))) return false
      if (isOwnedElsewhere(current.owner) || !isCurrent()) return false
      await db.adapterInstances.update(id, {
        settings: { ...(current.settings ?? {}), ilinkCheckpoint: next },
        updatedAt: Date.now(),
      })
      if (!isCurrent()) throw superseded
      return true
    })
    .catch((error: unknown) => {
      if (error === superseded) return false
      throw error
    })
}

export async function deleteAdapterInstance(id: string): Promise<void> {
  const scope = captureDatabaseScope()
  const db = getDb()
  const host = hostWriter()
  if (host) {
    // The Host removes the row, its secrets and its tombstone; the mirror only
    // drops its copy.
    await host.remove(id)
    scope.assertActive()
    await db.adapterInstances.delete(id)
    return
  }
  await db.transaction("rw", db.adapterInstances, db.syncTombstones, async () => {
    // Paired clients mirror `adapterInstances` and hear about a removed
    // connector only through this tombstone.
    await recordTombstones("adapterInstances", [id], undefined, undefined, db)
    scope.assertActive()
    await db.adapterInstances.delete(id)
  })
  // v51 — Heartbeats live in their own `connectorHeartbeats` table whose only
  // bound is the per-adapter 48h retention sweep inside `recordHeartbeatNow`,
  // which runs ONLY while the adapter is running. A deleted adapter never
  // heartbeats again, so without this reap its rows leak forever (the old
  // global 5000-row audit cap that used to evict them is gone). Best-effort:
  // a cleanup failure must not block the delete itself.
  scope.assertActive()
  try {
    await db.connectorHeartbeats.where("adapterId").equals(id).delete()
  } catch {
    // Stale schema (table missing) or transient error — ignore.
  }
}

/**
 * Strip host-private credential pointers (`credentialsRef`) and outbound
 * recipient grants (`outboundRecipients`) before an adapter instance row
 * crosses any plugin boundary (`ctx.connectors`, `ctx.resources`).
 */
export function stripAdapterInstanceSecrets<T extends Record<string, unknown>>(
  row: T
): Omit<T, "credentialsRef" | "outboundRecipients"> {
  const copy: Record<string, unknown> = { ...row }
  delete copy.credentialsRef
  delete copy.outboundRecipients
  return copy as Omit<T, "credentialsRef" | "outboundRecipients">
}
