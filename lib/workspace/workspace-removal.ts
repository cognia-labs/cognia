/**
 * The durable record of a workspace removal that has not finished.
 *
 * Removing a workspace is several commits, not one: its contents move to
 * Default or are deleted (one transaction), the cleanup a deletion leaves
 * behind (media bytes, Squad content objects, the remote vector collection),
 * its schedules, its execution ports, and finally its row. A failure part way
 * used to leave conversations moved and the workspace still listed, with only
 * a generic "couldn't remove" to show for it.
 *
 * Before the first of those commits the project store writes this marker on
 * the workspace row, and after each one it records the stage as done. A
 * removal that stops part way therefore says, in the workspace manager, what
 * already happened, what is left and why it stopped; Retry runs only what is
 * left, with the mode the first attempt chose once the contents are settled
 * (contents moved to Default cannot then be "deleted with the workspace"). The
 * row goes, and the marker with it, only when every stage is done.
 *
 * Kept in `Project.metadata` under {@link REMOVAL_METADATA_KEY}: the row is the
 * thing being removed and the only record that lives exactly as long as the
 * removal does, and the plugin contract's `Project` type stays as it is.
 */

import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ProjectCleanupStep, ProjectRemovalMode } from "@/lib/db/project-scope"
import type { ScheduleRebindResult, ScheduleRebindStep } from "./rebind-workspace-schedules"
import { isWorkspaceBeingRemoved } from "./workspace-removal-fence"

export const REMOVAL_METADATA_KEY = "cognia:removal"

/**
 * The commits a removal makes, in order. `row` is the last one, the row's own
 * deletion: it is never recorded as done (the record goes with the row), only
 * as where an attempt stopped.
 */
export const PROJECT_REMOVAL_STAGES = ["contents", "cleanup", "schedules", "ports", "row"] as const
export type ProjectRemovalStage = (typeof PROJECT_REMOVAL_STAGES)[number]

/**
 * Cross-process lease stamped onto the durable removal marker while a removal
 * is actively executing (F27 / X11). Prevents another process sharing the same
 * database (e.g. Headless Node backend + Desktop) from writing into, moving sessions
 * into, freezing handoffs in, or starting a competing removal on the workspace.
 */
export interface ProjectRemovalLease {
  ownerId: string
  expiresAt: number
}

/** How long a removal lease stays valid without a stage refresh. */
export const REMOVAL_LEASE_TTL_MS = 2 * 60_000

/** Stable owner id for this running process's removal leases. */
export const currentRemovalLeaseOwnerId: string =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `removal-owner-${Date.now()}-${Math.random().toString(36).slice(2)}`

export interface ProjectRemovalMarker {
  mode: ProjectRemovalMode
  startedAt: number
  /** Stages committed so far. */
  done: ProjectRemovalStage[]
  /** What the schedule stage does, decided before the contents were touched. */
  schedules: ScheduleRebindStep[]
  /** Each schedule's result, once the stage ran. */
  scheduleResults?: ScheduleRebindResult[]
  /**
   * Apps already uninstalled, by name, each recorded as soon as it was gone.
   * They come before the contents and cannot be undone, so a removal that stops
   * between two of them has changed something even with no stage done.
   */
  uninstalledApps?: string[]
  /**
   * The conversations whose share links the person asked to revoke. Kept here
   * because it is carried out once the workspace is gone, which may be a Retry
   * that asks nothing again.
   */
  revokeShareLinksOf?: string[]
  /** Cleanup a committed deletion left behind; the row stays until it is done. */
  residue: ProjectCleanupStep[]
  /** Active cross-process lease while a removal is executing; cleared on stop/failure. */
  lease?: ProjectRemovalLease
  /** Why the last attempt stopped. */
  failure?: { stage: ProjectRemovalStage; message: string; at: number }
}

const MODES: ReadonlySet<string> = new Set(["detach", "delete-data"])
const STAGES: ReadonlySet<string> = new Set(PROJECT_REMOVAL_STAGES)
const CLEANUP: ReadonlySet<string> = new Set(["media", "runtime-objects", "vectors"])

/**
 * The marker on `project`, or `undefined`. Validated field by field: metadata
 * is plugin-writable, and a malformed marker must read as none rather than
 * steer a removal.
 */
export function readRemovalMarker(
  project: Pick<Project, "metadata"> | null | undefined
): ProjectRemovalMarker | undefined {
  const raw = project?.metadata?.[REMOVAL_METADATA_KEY]
  if (!raw || typeof raw !== "object") return undefined
  const value = raw as Record<string, unknown>
  if (typeof value.mode !== "string" || !MODES.has(value.mode)) return undefined
  if (typeof value.startedAt !== "number") return undefined
  if (
    !Array.isArray(value.done) ||
    !value.done.every((s) => typeof s === "string" && STAGES.has(s))
  )
    return undefined
  if (!Array.isArray(value.schedules)) return undefined
  const residue = Array.isArray(value.residue)
    ? (value.residue.filter((s) => typeof s === "string" && CLEANUP.has(s)) as ProjectCleanupStep[])
    : []
  const failure = value.failure as ProjectRemovalMarker["failure"] | undefined
  const rawLease = value.lease as Partial<ProjectRemovalLease> | undefined
  const lease =
    rawLease &&
    typeof rawLease === "object" &&
    typeof rawLease.ownerId === "string" &&
    rawLease.ownerId.length > 0 &&
    typeof rawLease.expiresAt === "number"
      ? { ownerId: rawLease.ownerId, expiresAt: rawLease.expiresAt }
      : undefined
  return {
    mode: value.mode as ProjectRemovalMode,
    startedAt: value.startedAt,
    done: value.done as ProjectRemovalStage[],
    schedules: value.schedules as ScheduleRebindStep[],
    ...(Array.isArray(value.scheduleResults)
      ? { scheduleResults: value.scheduleResults as ScheduleRebindResult[] }
      : {}),
    ...(Array.isArray(value.uninstalledApps)
      ? { uninstalledApps: value.uninstalledApps.filter((name) => typeof name === "string") }
      : {}),
    ...(Array.isArray(value.revokeShareLinksOf)
      ? {
          revokeShareLinksOf: value.revokeShareLinksOf.filter((id) => typeof id === "string"),
        }
      : {}),
    residue,
    ...(lease ? { lease } : {}),
    ...(failure &&
    typeof failure === "object" &&
    STAGES.has(failure.stage) &&
    typeof failure.message === "string"
      ? { failure }
      : {}),
  }
}

/** Whether a removal that has not finished already moved or deleted this workspace's contents. */
export function projectContentsRemoved(
  project: Pick<Project, "metadata"> | null | undefined
): boolean {
  return readRemovalMarker(project)?.done.includes("contents") ?? false
}

/** True when any process currently holds a non-expired removal lease on `project` (F27 / X11). */
export function hasActiveRemovalLease(
  project: Pick<Project, "metadata"> | null | undefined,
  now: number = Date.now()
): boolean {
  const lease = readRemovalMarker(project)?.lease
  return Boolean(lease && lease.expiresAt > now)
}

/** A failed removal releases its lease but won't revisit already evacuated contents. */
export function acceptsWorkspaceMove(
  project: Pick<Project, "id" | "isArchived" | "metadata"> | null | undefined,
  now = Date.now()
): boolean {
  if (!project || project.isArchived || isWorkspaceBeingRemoved(project.id)) return false
  return !projectContentsRemoved(project) && !hasActiveRemovalLease(project, now)
}

/** True when a DIFFERENT process holds a non-expired removal lease on `project` (F27 / X11). */
export function isForeignRemovalLeaseHeld(
  project: Pick<Project, "metadata"> | null | undefined,
  now: number = Date.now(),
  ownerId: string = currentRemovalLeaseOwnerId
): boolean {
  const lease = readRemovalMarker(project)?.lease
  return Boolean(lease && lease.expiresAt > now && lease.ownerId !== ownerId)
}

/** `metadata` with the marker set, or removed when `marker` is `undefined`. */
export function metadataWithRemovalMarker(
  metadata: Project["metadata"],
  marker: ProjectRemovalMarker | undefined
): Record<string, unknown> | undefined {
  const next: Record<string, unknown> = { ...(metadata ?? {}) }
  if (marker) next[REMOVAL_METADATA_KEY] = marker
  else delete next[REMOVAL_METADATA_KEY]
  return Object.keys(next).length > 0 ? next : undefined
}

/** Why a removal was refused before it changed anything. */
export type WorkspaceBusyReason = "session-running" | "session-locked"

/**
 * Refused at the removal's admission: a conversation of the workspace
 * has a turn in flight, or is frozen for a cross-host handoff. Nothing was
 * moved or deleted.
 */
export class WorkspaceBusyError extends Error {
  readonly code = "workspace_busy"

  constructor(
    readonly projectId: string,
    readonly reason: WorkspaceBusyReason
  ) {
    super(`Workspace ${projectId} cannot be removed: ${reason}`)
    this.name = "WorkspaceBusyError"
  }
}

/** What the person saw in the confirm and agreed to. */
export interface RemovalConfirmation {
  /** The installed apps "delete data" uninstalls. */
  installIds?: readonly string[]
  /** What happens to each schedule. Absent: nobody was shown a plan. */
  schedules?: readonly ScheduleRebindStep[]
  /** The conversations whose share links are revoked once the workspace is gone. */
  revokeShareLinksOf?: readonly string[]
}

/**
 * The workspace's schedules are no longer the ones the person confirmed.
 * Refused at admission: nothing was moved, deleted or paused.
 */
export class WorkspaceSchedulesChangedError extends Error {
  readonly code = "workspace_schedules_changed"

  constructor(readonly projectId: string) {
    super(`The schedules of workspace ${projectId} changed after the removal was confirmed`)
    this.name = "WorkspaceSchedulesChangedError"
  }
}

/**
 * A removal stopped after it had started committing. The workspace row stays,
 * carrying `marker`; the manager shows it and offers Retry.
 */
export class WorkspaceRemovalIncompleteError extends Error {
  readonly code = "workspace_removal_incomplete"

  constructor(
    readonly projectId: string,
    readonly marker: ProjectRemovalMarker,
    options?: { cause?: unknown }
  ) {
    super(
      `Removal of workspace ${projectId} stopped at ${marker.failure?.stage ?? "cleanup"}`,
      options
    )
    this.name = "WorkspaceRemovalIncompleteError"
  }
}
