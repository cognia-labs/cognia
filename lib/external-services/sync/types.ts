/**
 * Shared type contracts and error classes for the external service synchronization engine.
 */

import type { AuthConnectionRef } from "@cognia/plugin-contract/types/plugin/plugin-auth"

/** Sync traversal mode: incremental from a saved cursor or full rescan. */
export type ExternalSyncMode = "incremental" | "full"

/** Single page of remote items, deletions, and continuation tokens returned by a sync driver. */
export interface ExternalSyncPage<Item> {
  items: Item[]
  /** Remote ids reported deleted in this page. */
  deleted?: string[]
  /** Absent on the terminal page. */
  nextPage?: string
  /** Terminal page only: the new committed opaque cursor. */
  cursor?: string
}

/** Provider-specific adapter fetching remote pages, applying updates, and tombstoning removed items. */
export interface ExternalSyncDriver<Item> {
  /** Yield after this many new pages, retaining the generation for the next run. */
  pageBudget?: number
  /** Enumerate full pages every pass without bypassing persisted retry delays. */
  fullScanOnly?: boolean
  itemId(item: Item): string
  fetchPage(input: {
    mode: ExternalSyncMode
    cursor?: string
    page?: string
    signal: AbortSignal
  }): Promise<ExternalSyncPage<Item>>
  /** Idempotent by itemId: a crash before checkpointing re-applies this page. */
  applyPage(
    page: { items: Item[]; deleted: string[] },
    ctx: { mode: ExternalSyncMode; generation: string; signal: AbortSignal }
  ): Promise<void>
  listKnownIds?(signal: AbortSignal): Promise<string[]>
  /** Idempotent: a crash before committing the terminal cursor repeats tombstones. */
  tombstone?(ids: string[], ctx: { generation: string; signal: AbortSignal }): Promise<void>
  /**
   * Finalize under the same exclusion, after tombstones and before committing the
   * cursor. Runs at least once: a failure or a crash before the commit repeats it,
   * and the tombstones, with the same `generation`.
   */
  complete?(ctx: { generation: string; signal: AbortSignal }): Promise<void>
}

/** Error thrown by a sync driver when an upstream service requests rate-limit backoff. */
export class ExternalSyncRateLimited extends Error {
  constructor(readonly retryAfterMs: number) {
    super("External sync rate limited")
    this.name = "ExternalSyncRateLimited"
  }
}

/** Error thrown by a sync driver when a stored incremental cursor is rejected and a full rescan is needed. */
export class ExternalSyncCursorInvalid extends Error {}

/** Identity and ownership metadata binding a sync cursor to the Host or a consumer plugin. */
export interface ExternalSyncTarget {
  key: string
  owner: "host" | `plugin:${string}`
  connectionRef?: AuthConnectionRef
}

/** Structured result summary returned when an external sync run finishes, defers, or fails. */
export interface ExternalSyncOutcome {
  status: "completed" | "deferred-offline" | "backoff" | "busy" | "cancelled" | "failed"
  mode: ExternalSyncMode
  pages: number
  applied: number
  tombstoned: number
  errorCode?: string
  truncated?: boolean
  /** Work is still owed, and this is the earliest time to go on with it. */
  retryAt?: number
}

/** Runtime overrides and cancellation hooks passed to `runExternalSync`. */
export interface ExternalSyncOptions {
  mode?: "auto" | "full"
  signal?: AbortSignal
  now?: () => number
  isOffline?: () => boolean
  random?: () => number
}

/** Dormant (ADR-0246): no shipped provider registers an expiring-subscription renewer yet. */
export interface ExternalSyncSubscription {
  id: string
  expiresAt: number
  renewAt: number
  state: "active" | "renew-failed"
  attempts: number
}

/** Callback renewing an expiring push subscription and returning its replacement ID and expiry timestamp. */
export type ExternalSyncRenewer = (
  subscription: ExternalSyncSubscription,
  signal: AbortSignal
) => Promise<{ id: string; expiresAt: number }>
