/**
 * What account sync work on a database acts for (ADR-0215): one device of one
 * space, for as long as the engine that started it runs.
 *
 * A round awaits the network and WebCrypto between reading and writing. In
 * that time its engine can stop, and the same database can be armed for
 * another device or another person's space. So the binding is proved again
 * inside every transaction that writes (or reads what is about to be sent):
 * an answer that arrives late must not touch the new binding's rows, cursor or
 * outbox, and must not send the new binding's rows to the old space.
 */

import type { CogniaDB } from "@/lib/db/schema"

import type { AccountSyncCaptureState, AccountSyncCursorState } from "./types"

export interface SyncBinding {
  db: CogniaDB
  spaceId: string
  deviceId: string
  /** Aborted when the engine that owns this work stops. */
  signal?: AbortSignal
}

/** The work's engine stopped, or its database is armed for something else now. */
export class StaleBindingError extends Error {
  constructor() {
    super("this database no longer syncs as the device this round started for")
    this.name = "StaleBindingError"
  }
}

/** The pull cursor is not where this answer was pulled from; pull again from where it is. */
export class CursorMovedError extends Error {
  constructor() {
    super("the pull cursor moved while a pull was in flight")
    this.name = "CursorMovedError"
  }
}

export function isArmedFor(
  state: AccountSyncCaptureState | undefined,
  spaceId: string,
  deviceId: string
): boolean {
  return state?.spaceId === spaceId && state.deviceId === deviceId
}

export function assertRunning(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new StaleBindingError()
}

/** Call inside the committing transaction; `accountSyncState` must be one of its stores. */
export async function assertBound(binding: SyncBinding): Promise<void> {
  const capture = (await binding.db.accountSyncState.get("capture")) as
    AccountSyncCaptureState | undefined
  assertRunning(binding.signal)
  if (!isArmedFor(capture, binding.spaceId, binding.deviceId)) throw new StaleBindingError()
}

/** How far this database has pulled and pushed in `spaceId`; at the start for a new space. */
export async function cursorOf(db: CogniaDB, spaceId: string): Promise<AccountSyncCursorState> {
  const stored = (await db.accountSyncState.get("cursor")) as AccountSyncCursorState | undefined
  return stored?.spaceId === spaceId
    ? stored
    : { id: "cursor", spaceId, serverSeq: 0, deviceSeq: 0 }
}

/**
 * A pulled batch may move the cursor only from the position it was pulled at.
 * A class switched on rewinds the cursor (possibly from another window), and an
 * answer pulled before the rewind would skip everything the rewind asked for.
 */
export async function assertCursorAt(
  db: CogniaDB,
  spaceId: string,
  serverSeq: number
): Promise<void> {
  if ((await cursorOf(db, spaceId)).serverSeq !== serverSeq) throw new CursorMovedError()
}
