/**
 * One sync round: verify the list, hold the current key, replay what was
 * parked, push the outbox, pull and apply until caught up. A device with
 * nothing pulled yet, or one whose next ops are gone from the log, takes a
 * snapshot first (`snapshot-restore.ts`). The engine runs a
 * round whenever something may have changed (a local write, a socket notice,
 * a long-poll answer); tests run rounds directly.
 *
 * Push errors the round can fix itself, it fixes once: a sequence gap means
 * this device lost track of its own sequence (the cursor moves to what the
 * server expects; anything re-sent merges idempotently), a stale epoch means
 * another device rotated (the list and key are refreshed). A removal or an
 * integrity failure is the caller's to handle.
 */

import type { FoldedRegistry } from "@cognia/sync-protocol"

import type { DeviceKeys, EpochKeyChain } from "@/lib/account-sync/crypto"
import { currentKeyChain, verifyRegistry } from "@/lib/account-sync/registry-sync"
import { SyncApiError, type SyncApi } from "@/lib/account-sync/sync-api"
import type { AccountSyncVault } from "@/lib/account-sync/vault-store"
import { combineAbortSignals } from "@/lib/connectivity/capacitor-http"
import type { CogniaDB } from "@/lib/db/schema"

import { applyBatches, replayInbox, type ApplyDeps } from "./applier"
import { CursorMovedError, assertRunning, cursorOf } from "./binding"
import { createOpOriginChecker, type OpOriginChecker } from "./op-origin"
import { pushOutbox, storeDeviceSeq } from "./pusher"
import { completeUpTo, produceSnapshot } from "./snapshot-producer"
import { restoreFromSnapshot, type RestoreProgress } from "./snapshot-restore"
import type { AccountSyncOriginState, SyncedTableName } from "./types"

export class SyncDeviceRemovedError extends Error {
  constructor() {
    super("this device was removed from sync")
    this.name = "SyncDeviceRemovedError"
  }
}

export interface SyncRoundContext {
  db: CogniaDB
  api: SyncApi
  vault: AccountSyncVault
  spaceId: string
  now: () => number
  /**
   * Aborted when the engine running this round stops. The round then commits
   * nothing more and sends nothing more (`binding.ts`).
   */
  signal?: AbortSignal
  /**
   * Remote changes were committed to these tables. Called as each batch
   * commits (`applier.ts`), not once at the end: a round that fails on a later
   * batch or page has already applied, and moved the cursor past, the earlier
   * ones, and nothing would announce them again.
   */
  onApplied?: (tables: ReadonlySet<SyncedTableName>) => void
  /** A snapshot is being taken in, chunk by chunk; null once that is over. */
  onRestoring?: (progress: RestoreProgress | null) => void
}

export interface SyncRoundOptions {
  /** Let the first pull wait up to this long for new ops (long-poll mode). */
  waitS?: number
  /**
   * Ends that wait: the round then finishes without a pull (`waitEnded`). A pull
   * that has its answer is applied as usual, so the cursor moves in one place.
   */
  waitUntil?: AbortSignal
  /** Skip pushing (a round started only to pull). */
  pullOnly?: boolean
  /**
   * Only push: no replay, no pull. The engine runs pushes and pulls in two
   * lanes so a change goes up while a long-poll pull is still waiting.
   */
  pushOnly?: boolean
}

export interface SyncRoundResult {
  pushed: number
  applied: number
  parked: number
  tables: Set<SyncedTableName>
  epoch: number
  tooLarge: string[]
  /** The list's head after the round, for the caller's next comparison. */
  registryHead: { seq: number; hash: string }
  /**
   * How long to wait before making the snapshot the service asked for, ms;
   * null when it did not ask, or it is not this device's to make.
   */
  snapshotAfterMs: number | null
  /** Its wait was ended (`waitUntil`) before anything came, so nothing was pulled. */
  waitEnded?: boolean
}

/** A desktop or a headless host makes the snapshot at once; a browser only if none did. */
const WEB_SNAPSHOT_DELAY_MS = 60_000

/** When this device should make the account's snapshot. A phone does only if every device is one. */
function snapshotDelay(registry: FoldedRegistry, deviceId: string): number | null {
  const active = Object.values(registry.state.devices).filter((item) => item.status === "active")
  switch (registry.state.devices[deviceId]!.platform) {
    case "desktop":
      return 0
    case "web":
      return WEB_SNAPSHOT_DELAY_MS
    case "mobile":
      return active.every((item) => item.platform === "mobile") ? 0 : null
  }
}

interface Keys {
  registry: FoldedRegistry
  chain: EpochKeyChain
  origin: OpOriginChecker
}

async function keysFor(ctx: SyncRoundContext, device: DeviceKeys): Promise<Keys> {
  const registry = await verifyRegistry(ctx.api, ctx.vault)
  if (!registry) throw new SyncApiError("space_empty", 409, "this account has no sync devices yet")
  if (registry.state.devices[device.deviceId]?.status !== "active")
    throw new SyncDeviceRemovedError()
  const storedOrigin = (await ctx.db.accountSyncState.get("origin")) as
    AccountSyncOriginState | undefined
  const initialLastEpoch =
    storedOrigin?.spaceId === ctx.spaceId ? storedOrigin.lastEpochByDevice : undefined
  return {
    registry,
    chain: await currentKeyChain(ctx.api, ctx.vault, registry.state, device),
    origin: createOpOriginChecker(registry, initialLastEpoch),
  }
}

export async function runSyncRound(
  ctx: SyncRoundContext,
  device: DeviceKeys,
  options: SyncRoundOptions = {}
): Promise<SyncRoundResult> {
  let keys = await keysFor(ctx, device)
  const applyDeps = (): ApplyDeps => ({
    db: ctx.db,
    spaceId: ctx.spaceId,
    deviceId: device.deviceId,
    registry: keys.registry,
    chain: keys.chain,
    origin: keys.origin,
    now: ctx.now,
    signal: ctx.signal,
    ...(ctx.onApplied ? { onApplied: ctx.onApplied } : {}),
  })
  const result: SyncRoundResult = {
    pushed: 0,
    applied: 0,
    parked: 0,
    tables: new Set(),
    epoch: keys.registry.state.epoch,
    tooLarge: [],
    registryHead: keys.registry.state.head,
    snapshotAfterMs: null,
  }
  const absorb = (applied: {
    applied: number
    parked: number
    tables: ReadonlySet<SyncedTableName>
  }) => {
    result.applied += applied.applied
    result.parked += applied.parked
    for (const table of applied.tables) result.tables.add(table)
  }

  if (!options.pushOnly) absorb(await replayInbox(applyDeps()))

  if (!options.pullOnly) {
    for (let attempt = 0; ; attempt++) {
      try {
        const pushed = await pushOutbox({
          db: ctx.db,
          spaceId: ctx.spaceId,
          device,
          chain: keys.chain,
          epoch: keys.registry.state.epoch,
          signal: ctx.signal,
          push: (ops) => ctx.api.pushOps(device, ops),
        })
        result.pushed += pushed.pushed
        result.tooLarge.push(...pushed.tooLarge)
        break
      } catch (error) {
        if (!(error instanceof SyncApiError) || attempt > 0) throw error
        if (error.code === "seq_gap" && typeof error.details.expected === "number") {
          await storeDeviceSeq(
            {
              db: ctx.db,
              spaceId: ctx.spaceId,
              deviceId: device.deviceId,
              signal: ctx.signal,
            },
            error.details.expected - 1
          )
        } else if (error.code === "epoch_stale") {
          keys = await keysFor(ctx, device)
          if (!options.pushOnly) absorb(await replayInbox(applyDeps()))
        } else if (error.code === "device_revoked") {
          throw new SyncDeviceRemovedError()
        } else {
          throw error
        }
      }
    }
  }

  let waitS = options.waitS ?? 0
  let snapshotError: Error | null | undefined
  /** At most once a round: what the round before could not use, the next one may. */
  const restore = async () => {
    const outcome = await restoreFromSnapshot({
      db: ctx.db,
      api: ctx.api,
      device,
      registry: keys.registry,
      chain: keys.chain,
      spaceId: ctx.spaceId,
      now: ctx.now,
      signal: ctx.signal,
      onApplied: ctx.onApplied,
      onProgress: ctx.onRestoring,
    })
    snapshotError = outcome.kind === "unusable" ? outcome.error : null
    if (outcome.kind === "restored") absorb({ ...outcome, parked: 0 })
  }
  /** The API for a pull: one that waits also ends with `waitUntil`. */
  const waitingApi = (seconds: number): SyncApi => {
    if (seconds <= 0 || !options.waitUntil) return ctx.api
    return ctx.api.scoped(
      ctx.signal ? combineAbortSignals(ctx.signal, options.waitUntil) : options.waitUntil
    )
  }
  for (;;) {
    if (options.pushOnly) break
    assertRunning(ctx.signal)
    let view
    let pulledFrom: number
    try {
      pulledFrom = (await cursorOf(ctx.db, ctx.spaceId)).serverSeq
      if (pulledFrom === 0 && snapshotError === undefined) {
        await restore()
        continue
      }
      view = await waitingApi(waitS).pullOps(device, pulledFrom, waitS)
    } catch (error) {
      if (waitS > 0 && options.waitUntil?.aborted && !ctx.signal?.aborted) {
        result.waitEnded = true
        break
      }
      if (error instanceof CursorMovedError) continue
      if (error instanceof SyncApiError && error.code === "device_revoked")
        throw new SyncDeviceRemovedError()
      if (error instanceof SyncApiError && error.code === "snapshot_required") {
        if (snapshotError !== undefined) throw snapshotError ?? error
        waitS = 0
        await restore()
        continue
      }
      throw error
    }
    waitS = 0
    if (view.registryHead && view.registryHead.hash !== keys.registry.state.head.hash) {
      keys = await keysFor(ctx, device)
      absorb(await replayInbox(applyDeps()))
    }
    try {
      absorb(await applyBatches(applyDeps(), view.batches, pulledFrom))
    } catch (error) {
      if (error instanceof CursorMovedError) continue
      throw error
    }
    if (!view.more || view.batches.length === 0) {
      const binding = { ...ctx, deviceId: device.deviceId }
      if (view.snapshotDue && (await completeUpTo(binding)) !== null)
        result.snapshotAfterMs = snapshotDelay(keys.registry, device.deviceId)
      break
    }
  }
  result.epoch = keys.registry.state.epoch
  result.registryHead = keys.registry.state.head
  return result
}

/**
 * Makes the snapshot the service asked for (`snapshotAfterMs`). Resolves when
 * there is one, or when this device cannot speak for the account now.
 */
export async function runSnapshotRound(ctx: SyncRoundContext, device: DeviceKeys): Promise<void> {
  const { registry, chain } = await keysFor(ctx, device)
  try {
    await produceSnapshot({ ...ctx, device, registry, chain })
  } catch (error) {
    // Another device is making it, or just did.
    if (
      error instanceof SyncApiError &&
      (error.code === "snapshot_busy" || error.code === "snapshot_not_due")
    )
      return
    throw error
  }
}
