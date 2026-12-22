/**
 * How much of an org's issues, plans or runs one refresh has to read.
 *
 * The server's listing is the truth for a scope, so the safe pull is the whole
 * listing. It is also the expensive one: every change frame used to re-read and
 * rewrite the entire org for one row. This module answers "what is the least
 * that is still correct" for each pull:
 *
 * - **Everything** on the first pull of this process, when a caller asks for a
 *   reconciliation (the change feed dropped frames), when the set of workspaces
 *   this person can see changed (access appears and disappears without the rows
 *   being written), when the mirror holds fewer rows than it should or another
 *   server's, and at least once an hour.
 * - **What was written since** the newest row already held, on a server that
 *   answers `updatedSince`. Issues, plans and runs are never deleted one by one
 *   on the server, and every write moves `updatedAt`, so nothing is missed.
 * - **The workspaces the change frames named**, on a server that does not.
 *
 * What it remembers is per process. A new one starts from a full pull.
 */

import { listCollabWorkspaces } from "@/lib/db/collab-workspace-mirror"
import type { CollabMirrorRow, CollabMirrorScope } from "@/lib/db/collab-mirror-rows"
import { getDb } from "@/lib/db/schema"

import type { CollabClient, CollabRowOf, CollabRowResource } from "./client"

/** Two writes can commit out of `updatedAt` order; read back past that. */
export const DELTA_OVERLAP_MS = 60_000
/** Reconcile against the whole listing at least this often. */
export const FULL_RECONCILE_MS = 60 * 60_000
/** Beyond this many named workspaces, one org-wide listing is cheaper. */
export const MAX_SCOPED_WORKSPACES = 5

interface PullState {
  /** The server the held rows came from. The mirror is keyed by org alone. */
  source: string
  /** Newest `updatedAt` seen, on the server's clock. */
  watermark: number
  /** How far before `watermark` a write may have been missed. */
  overlap: number
  count: number
  fullAt: number
  /** Which workspaces the rows were listed for. */
  directory: string
}

const states = new Map<string, PullState>()
/** When a server last turned out not to know `updatedSince`, by base URL. */
const deltaRefusedAt = new Map<string, number>()

function stateKey(orgId: string, resource: CollabRowResource): string {
  return JSON.stringify([getDb().name, orgId, resource])
}

/** The next pull of this org reads everything, whatever is remembered. */
export function forgetMirrorPullState(orgId?: string): void {
  if (orgId === undefined) {
    states.clear()
    deltaRefusedAt.clear()
    return
  }
  for (const key of states.keys()) {
    if ((JSON.parse(key) as string[])[1] === orgId) states.delete(key)
  }
}

/** The workspaces this person can see in the org, as the mirror knows them. */
async function visibleDirectory(orgId: string): Promise<{ key: string; ids: Set<string> }> {
  const rows = await listCollabWorkspaces(orgId)
  return {
    key: JSON.stringify(rows.map((row) => [row.id, row.state ?? null]).sort()),
    ids: new Set(rows.map((row) => row.id)),
  }
}

/** Whether rows are held for another set of workspaces than the directory now lists. */
export async function isMirrorDirectoryStale(orgId: string): Promise<boolean> {
  const held = (["issues", "plans", "runs"] as const).flatMap((resource) => {
    const state = states.get(stateKey(orgId, resource))
    return state ? [state.directory] : []
  })
  if (held.length === 0) return false
  const { key } = await visibleDirectory(orgId)
  return held.some((directory) => directory !== key)
}

export interface MirrorPullScope extends CollabMirrorScope {
  /** Read the whole listing even if less would do. */
  full?: boolean
  /** The only workspaces the caller knows to have changed. */
  changedWorkspaceIds?: readonly string[]
}

export interface MirrorPullSource<
  R extends CollabRowResource,
  Row extends CollabMirrorRow & { updatedAt: number },
> {
  resource: R
  list: (query: { workspaceId?: string }) => Promise<CollabRowOf[R][]>
  toRow: (wire: CollabRowOf[R]) => Row
  replace: (scope: CollabMirrorScope, rows: Row[]) => Promise<void>
  merge: (rows: Row[]) => Promise<void>
  /** How many rows the mirror holds for an org. */
  count: (orgId: string) => Promise<number>
}

/**
 * Bring one mirror up to date and answer how many rows it holds for `scope`.
 *
 * Rows the server filed under another org are dropped: the writes are scoped by
 * org, so they would otherwise be planted in this one's mirror.
 */
export async function pullMirror<
  R extends CollabRowResource,
  Row extends CollabMirrorRow & { updatedAt: number },
>(
  client: CollabClient,
  scope: MirrorPullScope,
  source: MirrorPullSource<R, Row>,
  now: () => number,
  /** Throws once the answer belongs to a profile that is no longer open. */
  assertCurrent: () => void = () => {}
): Promise<number> {
  const { orgId, workspaceId } = scope
  const own = (wires: CollabRowOf[R][]) =>
    wires.filter((wire) => wire.orgId === orgId).map(source.toRow)

  // A caller that names one workspace gets exactly that listing. It says
  // nothing about the rest of the org, so nothing is remembered from it.
  const key = stateKey(orgId, source.resource)
  if (workspaceId !== undefined) {
    const rows = own(await source.list({ workspaceId }))
    assertCurrent()
    // Two servers' rows are now mixed; only a whole listing sorts them out.
    if (states.get(key)?.source !== client.baseUrl) states.delete(key)
    await source.replace({ orgId, workspaceId }, rows)
    return rows.length
  }

  const directory = await visibleDirectory(orgId)
  const state = states.get(key)
  const startedAt = now()
  const incremental =
    !scope.full &&
    state !== undefined &&
    state.source === client.baseUrl &&
    state.directory === directory.key &&
    startedAt - state.fullAt < FULL_RECONCILE_MS &&
    (await source.count(orgId)) >= state.count

  if (incremental) {
    const refusedAt = deltaRefusedAt.get(client.baseUrl)
    if (refusedAt === undefined || startedAt - refusedAt >= FULL_RECONCILE_MS) {
      const changed = await client.listUpdatedSince(
        orgId,
        source.resource,
        state.watermark - state.overlap
      )
      if (changed) {
        const rows = own(changed)
        assertCurrent()
        await source.merge(rows)
        state.count = await source.count(orgId)
        state.watermark = newest(rows, state.watermark)
        state.overlap = DELTA_OVERLAP_MS + Math.max(0, now() - startedAt)
        return state.count
      }
      deltaRefusedAt.set(client.baseUrl, startedAt)
    }
    const named = [...new Set(scope.changedWorkspaceIds ?? [])]
    if (
      named.length > 0 &&
      named.length <= MAX_SCOPED_WORKSPACES &&
      named.every((id) => directory.ids.has(id))
    ) {
      for (const id of named) {
        const rows = own(await source.list({ workspaceId: id }))
        assertCurrent()
        await source.replace({ orgId, workspaceId: id }, rows)
      }
      // The watermark stays: these listings say nothing about the workspaces
      // they left out.
      state.count = await source.count(orgId)
      return state.count
    }
  }

  const rows = own(await source.list({}))
  assertCurrent()
  await source.replace({ orgId }, rows)
  states.set(key, {
    source: client.baseUrl,
    watermark: newest(rows, 0),
    // A row written while the pages were being read can have moved past them,
    // with an older stamp than a row seen on the last page.
    overlap: DELTA_OVERLAP_MS + Math.max(0, now() - startedAt),
    count: rows.length,
    fullAt: startedAt,
    directory: directory.key,
  })
  return rows.length
}

function newest(rows: readonly { updatedAt: number }[], floor: number): number {
  let latest = floor
  for (const row of rows) if (row.updatedAt > latest) latest = row.updatedAt
  return latest
}
