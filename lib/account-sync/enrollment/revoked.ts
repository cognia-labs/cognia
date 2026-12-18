/**
 * Acting on being removed (protocol §5.5, ADR-0215 §10).
 *
 * Proof first. A device deletes its keys only when the VERIFIED list holds a
 * validly signed revoke entry for its own id and key: a bare `403
 * device_revoked`, a list it cannot verify, or an integrity failure proves
 * nothing, deletes nothing and locks nothing. On proof it deletes its device
 * keys and key chain, keeps the pin, and records when and by which device it
 * was removed (with that device's name, opened while the key chain is still
 * here). Synced secrets are a class of their own that does not exist yet
 * (ADR-0215 phase 5); the device keys and key chain are every account sync
 * secret a device holds today.
 *
 * Then the profile that owned the keys (`secureRemovedProfile`), once per
 * removal:
 *
 * - Sync stops. Without keys the engine never starts again, change capture
 *   for the space is disarmed, and the poller stops looking: from then on it
 *   reads only the local record and contacts the sync host again only when
 *   the person adds this device back.
 * - "Unlock automatically on this device" is withdrawn for that profile, so
 *   its next open, after any restart, asks for the local password.
 * - That profile is locked if, and only if, it is the profile this runtime
 *   has open and still the same opening as when the removal was detected. A
 *   profile that became active meanwhile is never locked; when the owner is
 *   not the open profile nothing is locked at all.
 * - The device-managed workspace has no password and opens itself, so
 *   locking it would mean nothing: only its sync stops.
 * - The local content stays, encrypted under the profile's own unlock.
 *   Deleting it is the separate "delete profile" action, with its own
 *   confirmation; nothing here deletes a profile.
 *
 * What was done is stored with the removal (`RemovalDisposition`) so the
 * account page can still say so once the profile is opened again.
 */

import type { FoldedRegistry } from "@cognia/sync-protocol"

import type { DeviceKeys } from "../crypto"
import { deviceNames } from "../device-names"
import { verifyRegistry } from "../registry-sync"
import type { RemovalDisposition, RemovalRecord } from "../vault-store"
import type { AccountSyncContext } from "./context"

/** The removal the verified list proves for `device`, or null. */
export function provenRemoval(
  registry: FoldedRegistry,
  device: Pick<DeviceKeys, "deviceId" | "signPub">
): RemovalRecord | null {
  const entry = registry.state.devices[device.deviceId]
  if (!entry || entry.status !== "revoked" || entry.signPub !== device.signPub) return null
  const revoke = registry.entries.find(
    (hashed) =>
      hashed.signed.entry.type === "revoke-device" && hashed.signed.entry.seq === entry.revokedSeq
  )
  if (
    !revoke ||
    revoke.signed.entry.type !== "revoke-device" ||
    revoke.signed.entry.deviceId !== device.deviceId
  ) {
    return null
  }
  return { at: revoke.signed.entry.at, seq: revoke.signed.entry.seq, by: entry.revokedBy! }
}

/** The remover's name, while this device can still open it; never guessed. */
async function removerName(
  context: AccountSyncContext,
  registry: FoldedRegistry,
  by: string
): Promise<string | null> {
  try {
    const chain = await context.vault.loadKeyChain()
    if (!chain) return null
    return (await deviceNames(registry.state, chain)).get(by) ?? null
  } catch {
    // A name that does not open is left out; the removal itself stands.
    return null
  }
}

/** Forgets this device's keys if, and only if, the list proves it was removed. */
export async function applyRevocation(
  context: AccountSyncContext,
  registry: FoldedRegistry,
  device: DeviceKeys
): Promise<RemovalRecord | null> {
  const proven = provenRemoval(registry, device)
  if (!proven) return null
  const byName = await removerName(context, registry, proven.by)
  const removal: RemovalRecord = byName ? { ...proven, byName } : proven
  await context.vault.forgetDevice(removal)
  return removal
}

/** After a `403 device_revoked`: verify the list and act only on proof. */
export async function handleRevokedAnswer(
  context: AccountSyncContext,
  device: DeviceKeys
): Promise<RemovalRecord | null> {
  const registry = await verifyRegistry(context.api, context.vault)
  return registry ? applyRevocation(context, registry, device) : null
}

/** The profile a runtime has open, and the counter that moves on every lock, unlock and switch. */
export interface OpenProfile {
  localAccountId: string
  revision: number
}

/**
 * The local profile side of a removal, provided by the app
 * (`lib/account-sync/removed-profile-host.ts`). Nothing here can delete a
 * profile: that stays a separate action with its own confirmation.
 */
export interface RemovedProfileHost {
  /** How the profile unlocks on this device, or null when it does not exist here. */
  profile(localAccountId: string): { deviceManaged: boolean; remembered: boolean } | null
  /** Turns "unlock automatically on this device" off for a password profile. */
  withdrawRememberedUnlock(localAccountId: string): Promise<void>
  /** The profile this runtime has open right now, or null while none is. */
  openProfile(): OpenProfile | null
  /** Locks the open profile. Called only right after `openProfile()` matched the detection. */
  lock(): Promise<void>
  /** Disarms change capture for `spaceId` on the profile's own database when it is open here. */
  stopCapture(localAccountId: string, spaceId: string): Promise<void>
}

export interface RemovalDetection {
  /** `RemovedProfileHost.openProfile()` taken when the removal was seen. */
  opened: OpenProfile | null
  /**
   * This runtime saw the device enrolled just before (another runtime of the
   * same profile may have acted on the removal already, so its record has a
   * disposition, but this one still has the profile open).
   */
  sawEnrolled: boolean
}

const PROFILE_RANK: Record<RemovalDisposition["profile"], number> = {
  "device-managed": 0,
  "not-open": 1,
  locked: 2,
}
const REMEMBERED_RANK: Record<RemovalDisposition["rememberedUnlock"], number> = {
  "not-applicable": 0,
  off: 1,
  failed: 2,
  withdrawn: 3,
}

/**
 * Two runtimes of one profile (two tabs) may each act on the same removal.
 * The record keeps the strongest thing any of them did: a lock over no lock,
 * a withdrawal over a failure or nothing to withdraw, and the first time.
 */
export function mergeRemovalDispositions(
  previous: RemovalDisposition | undefined,
  next: RemovalDisposition
): RemovalDisposition {
  if (!previous) return next
  return {
    at: Math.min(previous.at, next.at),
    profile:
      PROFILE_RANK[next.profile] >= PROFILE_RANK[previous.profile]
        ? next.profile
        : previous.profile,
    rememberedUnlock:
      REMEMBERED_RANK[next.rememberedUnlock] >= REMEMBERED_RANK[previous.rememberedUnlock]
        ? next.rememberedUnlock
        : previous.rememberedUnlock,
  }
}

/** Removal keys (`profile`, space, revoke sequence) this process already acted on. */
const actedOn = new Set<string>()

/** Test seam. */
export function __resetRemovalActions(): void {
  actedOn.clear()
}

function sameOpening(
  now: OpenProfile | null,
  detected: OpenProfile | null,
  owner: string
): boolean {
  return (
    detected !== null &&
    now !== null &&
    detected.localAccountId === owner &&
    now.localAccountId === owner &&
    now.revision === detected.revision
  )
}

function warn(step: string, error: unknown): void {
  console.warn(`account sync: ${step} after this device was removed failed`, error)
}

/**
 * Stops sync for the profile that owned the removed keys, withdraws its
 * remembered unlock and locks it when it is the open one (see the header).
 *
 * Acts once per removal: when the record has no disposition yet and this
 * process has not acted on it, or when this runtime saw the device enrolled
 * just before. Otherwise it only makes sure capture is disarmed. Returns the
 * record to show (with what was done), or null when the removal no longer
 * stands because the device was added back meanwhile. Never throws: each
 * step's failure is folded into the disposition or warned about, and a lock
 * that was due is attempted even when the record could not be written.
 */
export async function secureRemovedProfile(
  context: AccountSyncContext,
  removal: RemovalRecord,
  host: RemovedProfileHost,
  detection: RemovalDetection
): Promise<RemovalRecord | null> {
  const owner = context.session.localAccountId
  const spaceId = context.session.spaceId
  try {
    await host.stopCapture(owner, spaceId)
  } catch (error) {
    warn("disarming capture", error)
  }

  let loaded: RemovalRecord | null
  try {
    loaded = await context.vault.loadRemoval()
  } catch (error) {
    // The profile's secret store is unreadable (locked): nothing to act on now.
    warn("reading the removal record", error)
    return removal
  }
  if (!loaded || loaded.seq !== removal.seq) return loaded
  const current: RemovalRecord = loaded

  const actionKey = `${owner}\u0000${spaceId}\u0000${current.seq}`
  const due = detection.sawEnrolled || (!current.disposition && !actedOn.has(actionKey))
  if (!due) return current
  actedOn.add(actionKey)

  const profile = host.profile(owner)
  const deviceManaged = profile?.deviceManaged === true
  let rememberedUnlock: RemovalDisposition["rememberedUnlock"]
  if (!profile || deviceManaged) {
    rememberedUnlock = "not-applicable"
  } else if (!profile.remembered) {
    rememberedUnlock = "off"
  } else {
    try {
      await host.withdrawRememberedUnlock(owner)
      rememberedUnlock = "withdrawn"
    } catch (error) {
      warn("turning off automatic unlock", error)
      rememberedUnlock = "failed"
    }
  }

  const lockDue = !deviceManaged && sameOpening(host.openProfile(), detection.opened, owner)
  const outcome = (profileOutcome: RemovalDisposition["profile"]): RemovalDisposition =>
    mergeRemovalDispositions(current.disposition, {
      at: context.now(),
      profile: profileOutcome,
      rememberedUnlock,
    })
  const record = async (disposition: RemovalDisposition): Promise<RemovalRecord | null> => {
    try {
      return await context.vault.recordRemovalDisposition(current.seq, disposition)
    } catch (error) {
      warn("recording what was done", error)
      return { ...current, disposition }
    }
  }

  // Recorded before locking: a lock closes the secret store on the web.
  let shown = await record(
    outcome(deviceManaged ? "device-managed" : lockDue ? "locked" : "not-open")
  )
  if (shown === null) return null
  if (lockDue) {
    // The write yielded: check again, synchronously before the lock, that the
    // same opening of the same profile is still the one in front of the person.
    if (sameOpening(host.openProfile(), detection.opened, owner)) {
      // The lock commits even when part of its teardown fails; the account
      // store reports such a failure itself.
      await host.lock().catch((error: unknown) => warn("locking the profile", error))
    } else {
      shown = await record(outcome("not-open"))
    }
  }
  return shown
}
