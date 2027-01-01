// Persistence for the workspace/project model. The `projects` table is the
// authority; `useProjectStore` keeps an in-memory copy of it, hydrated from
// `getAllProjects()` + `loadActiveProjectId()` on boot. A new row is written
// whole (`putProject`). Every later edit goes through `changeProject`, which
// changes the row as it is stored: the copy in memory may be older than what a
// removal, another window or the Host wrote since.
//
// The active-workspace pointer lives on the `AppSettings` singleton (not a
// second one-row table) — it reuses the already-hydrated settings store and
// its companion-sync `updatedAt` bump.

import { workspaceIdForPath } from "@/lib/workspace/locate-workspace"
import {
  isForeignRemovalLeaseHeld,
  metadataWithRemovalMarker,
  readRemovalMarker,
  type ProjectRemovalMarker,
} from "@/lib/workspace/workspace-removal"
import { WorkspaceRemovalInProgressError } from "@/lib/workspace/workspace-removal-fence"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { captureDatabaseScope, getDb } from "./schema"
import { getSettledRuntimeTargetRevision } from "@/lib/runtime/runtime-target-lifecycle"
import { getSettings, saveSettings } from "./settings"

/** All persisted projects. Empty array when none have been saved yet. */
export async function getAllProjects(): Promise<Project[]> {
  return getDb().projects.toArray()
}

/** Write a whole project row (keyed by `id`): a new one, never an edit. */
export async function putProject(project: Project): Promise<void> {
  await getDb().projects.put(project)
}

/**
 * Edit one stored row. `change` gets the row as the table has it and returns
 * the next one, or the same object when there is nothing to change. Returns the
 * row as stored; rejects for an unknown id and with whatever `change` throws,
 * with nothing written.
 */
export async function changeProject(
  id: string,
  change: (stored: Project) => Project
): Promise<Project> {
  const db = getDb()
  return db.transaction("rw", db.projects, async () => {
    const stored = await db.projects.get(id)
    if (!stored) throw new Error(`Workspace ${id} not found`)
    const next = change(stored)
    if (next !== stored) await db.projects.put(next)
    return next
  })
}

/**
 * Atomically claim a cross-process removal lease on `id` inside one Dexie `rw`
 * transaction (F27 / X11). Checks that no foreign non-expired lease is held,
 * derives the marker from the latest persisted row, and writes the updated row
 * before releasing the transaction lock.
 */
export async function claimProjectRemovalLease(
  id: string,
  buildMarker: (persisted: Project) => ProjectRemovalMarker,
  fallbackRow?: Project
): Promise<Project> {
  const db = getDb()
  return db.transaction("rw", db.projects, async () => {
    const persisted = (await db.projects.get(id)) ?? fallbackRow
    if (!persisted) throw new Error(`Workspace ${id} not found`)
    if (isForeignRemovalLeaseHeld(persisted)) {
      throw new WorkspaceRemovalInProgressError(id)
    }
    const marker = buildMarker(persisted)
    const next: Project = {
      ...persisted,
      metadata: metadataWithRemovalMarker(persisted.metadata, marker),
      updatedAt: new Date(),
    }
    await db.projects.put(next)
    return next
  })
}

/** The workspace row stopped being the one this removal has been working on. */
export class WorkspaceChangedDuringRemovalError extends Error {
  readonly code = "workspace_changed_during_removal"

  constructor(readonly projectId: string) {
    super("Workspace changed during deletion; retry deletion")
    this.name = "WorkspaceChangedDuringRemovalError"
  }
}

export function captureProjectRemovalScope(projectId: string) {
  const database = captureDatabaseScope()
  const target = getSettledRuntimeTargetRevision()
  const isActive = () =>
    target !== null && target === getSettledRuntimeTargetRevision() && database.isActive()
  const assertActive = () => {
    if (!isActive()) throw new WorkspaceChangedDuringRemovalError(projectId)
  }
  assertActive()
  return { ...database, isActive, assertActive }
}

/**
 * The persisted row, provided it is still the revision `expected` names: the
 * same edit stamp, under the same removal lease. Compared against the table and
 * never by object identity: the store re-adopts every row the table emits, this
 * removal's own writes included, so an unedited workspace is a new object after
 * each stage. Another window's edit moves the stamp; another account's row
 * under the same id, or a removal that took over, carries no lease of ours.
 * Must run inside a transaction that holds `projects`.
 */
function requireRemovalRevision(expected: Project, persisted: Project | undefined): Project {
  const owner = readRemovalMarker(expected)?.lease?.ownerId
  if (
    !persisted ||
    persisted.id !== expected.id ||
    !owner ||
    readRemovalMarker(persisted)?.lease?.ownerId !== owner ||
    +new Date(persisted.updatedAt) !== +new Date(expected.updatedAt)
  ) {
    throw new WorkspaceChangedDuringRemovalError(expected.id)
  }
  return persisted
}

/** Throws {@link WorkspaceChangedDuringRemovalError} unless `expected` is still current. */
export async function assertProjectRemovalCurrent(expected: Project): Promise<void> {
  const db = getDb()
  await db.transaction("r", db.projects, async () => {
    requireRemovalRevision(expected, await db.projects.get(expected.id))
  })
}

/**
 * Record a removal's next marker on the row it has been working on. Joins the
 * caller's transaction when it holds `projects`, which is how the contents and
 * the record that they moved commit together. Returns the row as written.
 */
export async function advanceProjectRemoval(
  expected: Project,
  marker: ProjectRemovalMarker
): Promise<Project> {
  const db = getDb()
  return db.transaction("rw", db.projects, async () => {
    const persisted = requireRemovalRevision(expected, await db.projects.get(expected.id))
    const next: Project = {
      ...persisted,
      metadata: metadataWithRemovalMarker(persisted.metadata, marker),
      // Strictly later, so two stages of one millisecond are two revisions.
      updatedAt: new Date(Math.max(Date.now(), +new Date(persisted.updatedAt) + 1)),
    }
    await db.projects.put(next)
    return next
  })
}

/**
 * Stop a removal: record why, and give up our lease. Written onto the latest
 * row rather than the revision the removal last saw, because the usual reason
 * to stop IS that the row moved on; an edit made meanwhile is kept. A row whose
 * lease is no longer ours is not ours to write: returns `undefined`.
 */
export async function releaseProjectRemoval(
  id: string,
  ownerId: string,
  failure: NonNullable<ProjectRemovalMarker["failure"]>
): Promise<Project | undefined> {
  const db = getDb()
  return db.transaction("rw", db.projects, async () => {
    const persisted = await db.projects.get(id)
    const marker = readRemovalMarker(persisted)
    if (!persisted || !marker || marker.lease?.ownerId !== ownerId) return undefined
    const { lease: _released, ...rest } = marker
    const next: Project = {
      ...persisted,
      metadata: metadataWithRemovalMarker(persisted.metadata, { ...rest, failure }),
      updatedAt: new Date(Math.max(Date.now(), +new Date(persisted.updatedAt) + 1)),
    }
    await db.projects.put(next)
    return next
  })
}

/**
 * Remove a project row by id. No-op when the id is unknown.
 *
 * The project, its issue tracker (ADR-0132) and their deletion markers
 * share a transaction. A failure leaves the workspace, its key reservations
 * and its issues intact.
 */
export async function deleteProjectRow(id: string, expected?: Project): Promise<void> {
  const scope = captureProjectRemovalScope(id)
  const { deleteIssueDataForWorkspace } = await import("./issue-projects")
  scope.assertActive()
  await deleteIssueDataForWorkspace(id, {
    deleteProjectRow: true,
    verifyProject(project) {
      scope.assertActive()
      if (expected) requireRemovalRevision(expected, project)
    },
  })
}

/** The persisted active-workspace id, or null when none is set. */
export async function loadActiveProjectId(): Promise<string | null> {
  return (await getSettings()).activeProjectId ?? null
}

/** Persist the active-workspace pointer onto the settings singleton. */
export async function persistActiveProjectId(id: string | null): Promise<void> {
  await saveSettings({ activeProjectId: id })
}

/**
 * The workspace that mounts `path`, or null when none does.
 *
 * For callers that know a directory and nothing else — a CLI `--cwd`, a
 * terminal tab, an adopted worktree. Reads Dexie rather than the store because
 * those callers run in shells where no store is hydrated.
 */
export async function findWorkspaceIdForPath(
  path: string | null | undefined
): Promise<string | null> {
  if (!path?.trim()) return null
  try {
    return workspaceIdForPath(path, await getAllProjects())
  } catch {
    return null
  }
}
