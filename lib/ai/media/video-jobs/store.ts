/**
 * Storage port for video jobs.
 *
 * The engine runs in two hosts: the app renderer, where jobs live in Dexie
 * (`lib/db/media-generation-jobs.ts`) and survive reloads, and the CLI, which
 * has no IndexedDB and keeps them in memory for the life of the process. The
 * host (`host.ts`) picks the store.
 */

import type { MediaGenerationJobRow, VideoJobStatus } from "./types"

/** Database/account identity captured when a job download is claimed. */
export interface MediaJobWriteScope {
  databaseName: string
  databaseEpoch: number
  localAccountId?: string
}

export interface MediaJobTransitionOptions {
  /** Require the row's current claim token to match before committing. */
  expectedClaimToken?: string
  /** Stamp a fresh download claim token onto the row (used on `generating -> downloading`). */
  claimToken?: string
  /** Refuse the write if the active database/account scope has changed. */
  scope?: MediaJobWriteScope
}

type StoredJobRow = MediaGenerationJobRow & { downloadClaimToken?: string }

export interface MediaJobStore {
  insert(row: MediaGenerationJobRow): Promise<void>
  get(id: string): Promise<MediaGenerationJobRow | undefined>
  /**
   * Atomically move a job from `from` to `to` and apply `patch`. Returns the
   * updated row, or `undefined` when the job is missing, no longer in `from`,
   * its claim token moved, or the active database scope changed.
   */
  transition(
    id: string,
    from: VideoJobStatus,
    to: VideoJobStatus,
    patch?: Partial<MediaGenerationJobRow>,
    options?: MediaJobTransitionOptions
  ): Promise<MediaGenerationJobRow | undefined>
  /** Patch a job that is still in `status`; returns the updated row. */
  update(
    id: string,
    status: VideoJobStatus,
    patch: Partial<MediaGenerationJobRow>,
    options?: MediaJobTransitionOptions
  ): Promise<MediaGenerationJobRow | undefined>
  /** Jobs in `status` whose `nextPollAt <= now`, oldest first. */
  listDue(status: VideoJobStatus, now: number): Promise<MediaGenerationJobRow[]>
  /** Every job in `status`. */
  listByStatus(status: VideoJobStatus): Promise<MediaGenerationJobRow[]>
  /** Capture the active persistence scope (Dexie DB name + epoch) if scoped. */
  captureScope?(): MediaJobWriteScope
  /** True while `scope` is still the active persistence target. */
  isScopeActive?(scope: MediaJobWriteScope): boolean
  /** True iff `id` is still in `downloading` under `claimToken` in `scope`. */
  hasActiveClaim?(id: string, claimToken: string, scope?: MediaJobWriteScope): Promise<boolean>
}

export function createInMemoryMediaJobStore(): MediaJobStore {
  const rows = new Map<string, StoredJobRow>()

  const apply = (
    id: string,
    guard: VideoJobStatus,
    next: VideoJobStatus,
    patch: Partial<MediaGenerationJobRow>,
    options?: MediaJobTransitionOptions
  ): MediaGenerationJobRow | undefined => {
    const row = rows.get(id)
    if (!row || row.status !== guard) return undefined
    if (
      options?.expectedClaimToken !== undefined &&
      row.downloadClaimToken !== options.expectedClaimToken
    ) {
      return undefined
    }
    const updated: StoredJobRow = { ...row, ...patch, id: row.id, status: next }
    if (options?.claimToken !== undefined) {
      updated.downloadClaimToken = options.claimToken
    } else if (next !== "downloading") {
      delete updated.downloadClaimToken
    }
    rows.set(id, updated)
    return updated
  }

  return {
    async insert(row) {
      if (rows.has(row.id)) throw new Error(`video job ${row.id} already exists`)
      rows.set(row.id, row)
    },
    async get(id) {
      return rows.get(id)
    },
    async transition(id, from, to, patch = {}, options) {
      return apply(id, from, to, patch, options)
    },
    async update(id, status, patch, options) {
      return apply(id, status, status, patch, options)
    },
    async hasActiveClaim(id, claimToken) {
      const row = rows.get(id)
      return row?.status === "downloading" && row.downloadClaimToken === claimToken
    },
    async listDue(status, now) {
      return [...rows.values()]
        .filter((row) => row.status === status && row.nextPollAt <= now)
        .sort((a, b) => a.nextPollAt - b.nextPollAt)
    },
    async listByStatus(status) {
      return [...rows.values()].filter((row) => row.status === status)
    },
  }
}
