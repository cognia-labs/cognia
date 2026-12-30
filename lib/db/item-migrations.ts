/**
 * The journal of always-on work moved to, or taken back from, a paired host
 * (ADR-0224). Table `itemMigrations` (v238).
 *
 * A move crosses two machines and several calls, any of which can fail or be
 * interrupted by a closed laptop. The journal is what makes it resumable and
 * idempotent: the operation id is minted once, here, before anything is sent,
 * and every host call carries it, so a resumed move finds what the host
 * already created instead of creating a second copy. It is also the record
 * the guided flow's result view and the device console read.
 *
 * One row per operation. A move and the take-back that reverses it are two
 * rows, so the history of an item reads in order.
 */

import { getDb } from "./schema"
import type { ScheduledTask } from "@/types/scheduler"
import type { TaskOccurrenceTarget } from "@/lib/scheduler/task-revision"
import type { OwnedItemKind } from "@cognia/plugin-contract/types/placement/item-owner"

export type ItemMigrationDirection = "move" | "take-back"

/**
 * Where an operation stands. Each state names what is already true, so a
 * resumed operation continues from the step after it:
 *
 *   * `prepared`: the operation id exists. Take-back may have saved task ledgers.
 *   * `created`: the host holds the item, not yet running (move only).
 *   * `fenced`: this machine's copy is a disabled placeholder (move), or has
 *     been restored and runs here again (take-back).
 *   * `completed`: the host runs it (move), or no longer holds it (take-back).
 *   * `awaiting-host`: a take-back done here while the host was unreachable;
 *     its copy is removed the next time the host answers.
 *   * `failed`: stopped on `error`, resumable from `resumeFrom`.
 */
export type ItemMigrationState =
  "prepared" | "created" | "fenced" | "completed" | "awaiting-host" | "failed"

export interface ItemMigrationHistoryEntry {
  state: ItemMigrationState
  at: number
  detail?: string
}

/**
 * Something that belongs to the item and moves with it, frozen when the
 * operation starts: today the scheduled messages set up in a connector's
 * chats (`connection:scheduled:digest`). Each keeps its id on the host.
 */
export interface ItemMigrationCompanion {
  kind: "scheduled-task"
  id: string
  label: string
  /** Its status here before the move, which a take-back restores when the host cannot say. */
  localStatus: string
}

/** Saved before remote deletion so a retry can restore an already removed task. */
export interface TakeBackTaskSnapshot {
  id: string
  target?: TaskOccurrenceTarget
  timing?: Pick<ScheduledTask, "trigger" | "nextRunAt" | "intervalAnchorMs">
  status: string
  runStats: {
    runCount: number
    successCount: number
    failureCount: number
    lastRunAt?: Date
  }
}

export interface ItemMigrationRow {
  operationId: string
  direction: ItemMigrationDirection
  moveOperationId?: string
  itemKind: OwnedItemKind
  /** The item's id on this machine. */
  itemId: string
  /** Its name when the operation started, for the journal and the result view. */
  itemLabel: string
  /** `RemoteHost.id` in this device's registry. */
  hostId: string
  hostLabel: string
  /** The item's id on the host, once known. */
  remoteItemId?: string
  /**
   * The local status before a move (`active`, `enabled`, …), restored by a
   * take-back that cannot read the host's.
   */
  localStatus: string
  /** What moves with the item; absent when nothing does. */
  companions?: ItemMigrationCompanion[]
  takeBackTasks?: TakeBackTaskSnapshot[]
  state: ItemMigrationState
  /** The state a `failed` operation resumes from. */
  resumeFrom?: Exclude<ItemMigrationState, "failed">
  error?: string
  history: ItemMigrationHistoryEntry[]
  createdAt: number
  updatedAt: number
}

export async function putItemMigration(row: ItemMigrationRow): Promise<void> {
  await getDb().itemMigrations.put(row)
}

export async function getItemMigration(operationId: string): Promise<ItemMigrationRow | undefined> {
  return getDb().itemMigrations.get(operationId)
}

const MOVE_RANK: Record<Exclude<ItemMigrationState, "failed">, number> = {
  prepared: 0,
  created: 1,
  fenced: 2,
  "awaiting-host": 2,
  completed: 3,
}

const TAKE_BACK_RANK: Record<Exclude<ItemMigrationState, "failed">, number> = {
  prepared: 0,
  created: 0,
  fenced: 1,
  "awaiting-host": 1,
  completed: 2,
}

function stateRank(
  direction: ItemMigrationDirection,
  state: Exclude<ItemMigrationState, "failed">
): number {
  return direction === "move" ? MOVE_RANK[state] : TAKE_BACK_RANK[state]
}

/**
 * Atomically claim or resume a migration operation for one `(itemKind, itemId)`
 * inside a single Dexie read-write transaction (W01). Prevents two concurrent
 * callers from minting competing operation IDs or overwriting another host's
 * in-flight move.
 */
export async function claimItemMigration(
  candidate: ItemMigrationRow
): Promise<{ row: ItemMigrationRow; resumed: boolean }> {
  const db = getDb()
  return db.transaction("rw", db.itemMigrations, async () => {
    const existing = (
      await db.itemMigrations
        .where("[itemKind+itemId]")
        .equals([candidate.itemKind, candidate.itemId])
        .toArray()
    ).sort((a, b) => a.createdAt - b.createdAt)
    const latest = existing.at(-1)
    // Reject cross-direction or `awaiting-host` conflicts so a new move/take-back
    // cannot overlap an unfinished operation or an uncleaned remote copy (W01).
    if (latest && latest.state !== "completed") {
      if (latest.state === "awaiting-host") {
        throw new Error(
          `migration_conflict: ${candidate.itemKind} ${candidate.itemId} has a pending host cleanup (${latest.operationId})`
        )
      }
      if (latest.direction !== candidate.direction) {
        throw new Error(
          `migration_conflict: ${candidate.itemKind} ${candidate.itemId} already has an unfinished ${latest.direction} (${latest.operationId})`
        )
      }
    }
    if (candidate.direction === "move" && latest?.direction === "move") {
      if (latest.state !== "completed" && latest.state !== "awaiting-host") {
        if (latest.hostId === candidate.hostId) {
          return { row: latest, resumed: true }
        }
        throw new Error(
          `migration_conflict: ${candidate.itemKind} ${candidate.itemId} already has an active move to ${latest.hostId}`
        )
      }
    }
    if (
      candidate.direction === "take-back" &&
      latest?.direction === "take-back" &&
      (latest.state === "prepared" || latest.state === "failed")
    ) {
      // The caller holds the cross-context item lock. A journal row survives a crash.
      if (
        latest.hostId === candidate.hostId &&
        (latest.remoteItemId ?? latest.itemId) === (candidate.remoteItemId ?? candidate.itemId) &&
        (!latest.moveOperationId || latest.moveOperationId === candidate.moveOperationId)
      ) {
        if (!latest.moveOperationId && candidate.moveOperationId) {
          latest.moveOperationId = candidate.moveOperationId
          await db.itemMigrations.put(latest)
        }
        return { row: latest, resumed: true }
      }
      throw new Error(
        `migration_conflict: ${candidate.itemKind} ${candidate.itemId} already has a take-back in progress`
      )
    }
    await db.itemMigrations.put(candidate)
    return { row: candidate, resumed: false }
  })
}

/**
 * Advance one operation and append the step to its history, in one
 * transaction so two tabs resuming the same operation cannot both record it.
 *
 * State progression is strictly monotonic (W01): terminal `completed` can never
 * regress to `failed` or an earlier step due to a late callback, and forward
 * steps never move backward.
 */
export async function advanceItemMigration(
  operationId: string,
  patch: Partial<
    Pick<ItemMigrationRow, "remoteItemId" | "error" | "resumeFrom" | "takeBackTasks">
  > & {
    state: ItemMigrationState
    detail?: string
  },
  now: number = Date.now()
): Promise<ItemMigrationRow> {
  const db = getDb()
  return db.transaction("rw", db.itemMigrations, async () => {
    const current = await db.itemMigrations.get(operationId)
    if (!current) throw new Error(`item_migration_missing: ${operationId}`)
    if (current.state === "completed") {
      return current
    }
    if (current.state === "awaiting-host" && patch.state === "failed") {
      return current
    }
    if (patch.state !== "failed" && current.state !== "failed") {
      const currentRank = stateRank(current.direction, current.state)
      const nextRank = stateRank(current.direction, patch.state)
      if (nextRank < currentRank) {
        return current
      }
    }
    const { detail, ...fields } = patch
    const next: ItemMigrationRow = {
      ...current,
      ...fields,
      updatedAt: now,
      history: [...current.history, { state: patch.state, at: now, ...(detail ? { detail } : {}) }],
    }
    if (patch.state !== "failed") {
      delete next.error
      delete next.resumeFrom
    }
    await db.itemMigrations.put(next)
    return next
  })
}

/** Every operation on one item, oldest first. */
export async function listItemMigrations(
  itemKind: OwnedItemKind,
  itemId: string
): Promise<ItemMigrationRow[]> {
  const rows = await getDb()
    .itemMigrations.where("[itemKind+itemId]")
    .equals([itemKind, itemId])
    .toArray()
  return rows.sort((a, b) => a.createdAt - b.createdAt)
}

/** The latest operation on one item, if any. */
export async function latestItemMigration(
  itemKind: OwnedItemKind,
  itemId: string
): Promise<ItemMigrationRow | undefined> {
  return (await listItemMigrations(itemKind, itemId)).at(-1)
}

/** Operations that stopped short of done: interrupted, failed, or waiting on a host. */
export async function listUnfinishedItemMigrations(): Promise<ItemMigrationRow[]> {
  const rows = await getDb()
    .itemMigrations.where("state")
    .anyOf(["prepared", "created", "fenced", "failed", "awaiting-host"])
    .toArray()
  return rows.sort((a, b) => a.createdAt - b.createdAt)
}

/** Recent operations for one host, newest first. */
export async function listHostItemMigrations(hostId: string): Promise<ItemMigrationRow[]> {
  const rows = await getDb().itemMigrations.where("hostId").equals(hostId).toArray()
  return rows.sort((a, b) => b.updatedAt - a.updatedAt)
}
