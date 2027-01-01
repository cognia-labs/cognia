/**
 * Issue-project (delivery container) CRUD — Dexie table `issueProjects` (v170).
 *
 * NAMING: `IssueProject.projectId` is the owning WORKSPACE (the repo-wide
 * isolation column). `IssueProject.id` is what issues reference through
 * `Issue.issueProjectId`. See the invariant block in `types/issues/index.ts`.
 *
 * Mechanical module — no gating, no LLM. Structure follows `lib/db/memories.ts`
 * (module doc → id helper → `*Input`/`*Patch`/`*Query` next to the function
 * that consumes them → flat async functions, all via `getDb()`).
 *
 * Resources are reference-only: a `workspace-root` resource points at a
 * `WorkspaceRoot.id` already mounted on the owning workspace. This module
 * never mounts anything — doing so would create a second directory source of
 * truth and bypass `lib/workspace/trust-gate.ts`.
 */

import {
  ISSUE_WAKEUP_INSTRUCTION_MAX,
  type IssueProject,
  type IssueProjectResource,
  type IssueProjectStatus,
  type IssuePriority,
  type IssueActor,
} from "@cognia/plugin-contract/types/issues/index"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { deriveProjectKey, isValidProjectKey } from "@/lib/issues/identifier"
import { readRemovalMarker } from "@/lib/workspace/workspace-removal"
import { getDb } from "./schema"
import { DEFAULT_PROJECT_ID } from "./project-defaults"
import { captureProjectRemovalScope } from "./projects"
import { retireIssueCounter } from "./issue-counters"
import { deleteIssueEventsForIssues } from "./issue-events"
import { assertNoActiveIssueRuns, deleteIssueRunsForIssues } from "./issue-runs"
import { cascadeIssueWakeups, recheckParentsAfterDeparture, type ChildDeparture } from "./issues"
import { deleteIssueCyclesForWorkspace } from "./issue-cycles"
import { recordTombstones } from "./tombstones"
import {
  RemoteContainerOwnedError,
  remoteContainerId,
  remoteContainerOwners,
  resourceKey,
  resourceLabel,
} from "@/lib/issues/sync/bindings"
import { pluginResourceForStorage } from "@/lib/issues/sync/plugin-resources"
import { isOwnedElsewhere, parseStoredItemOwner } from "@/lib/runtime/item-owner"

function newIssueProjectId(): string {
  return `iprj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Whether work may start on its own under a project. A paused project holds
 * every derived start (a wakeup, an IM card, a plugin) until it is resumed;
 * a completed or canceled one until it is reopened. A person naming a run
 * still may: the tracker does not argue with a person's explicit choice.
 */
export function isIssueProjectOpen(status: IssueProjectStatus): boolean {
  return status !== "paused" && status !== "completed" && status !== "canceled"
}

/**
 * Release the wakeup inputs held while the project was not open. Loaded
 * lazily, like `cascadeIssueWakeups`: the CRUD layer must not pull the
 * scheduler graph in at import time.
 */
function releaseProjectWakeups(issueProjectId: string): void {
  void import("@/lib/issues/wakeups/executor")
    .then(({ releaseHeldIssueWakeupsForProject }) =>
      releaseHeldIssueWakeupsForProject(issueProjectId)
    )
    .catch(() => {})
}

export interface CreateIssueProjectInput {
  /** Owning workspace id. */
  projectId: string
  name: string
  /** Explicit key; derived from `name` when omitted. Always uppercased. */
  key?: string
  description?: string
  status?: IssueProjectStatus
  priority?: IssuePriority
  lead?: IssueActor
  startDate?: number
  targetDate?: number
  resources?: IssueProjectResource[]
  icon?: string
}

/** Every key currently in use. Keys are globally unique, not per-workspace. */
export async function listTakenProjectKeys(): Promise<Set<string>> {
  const rows = await getDb().issueProjects.toArray()
  return new Set(rows.map((row) => row.key))
}

export async function createIssueProject(input: CreateIssueProjectInput): Promise<IssueProject> {
  const resources =
    input.resources?.map((resource) =>
      resource.kind === "plugin" ? pluginResourceForStorage(resource) : resource
    ) ?? []
  const db = getDb()
  const name = input.name.trim()
  if (!name) throw new Error("Project name is required")

  const taken = await listTakenProjectKeys()
  let key: string
  if (input.key) {
    key = input.key.trim().toUpperCase()
    if (!isValidProjectKey(key)) {
      throw new Error(`Invalid project key "${key}" — 2–5 characters, starting with a letter`)
    }
    if (taken.has(key)) throw new Error(`Project key "${key}" is already in use`)
  } else {
    key = deriveProjectKey(name, taken)
  }

  const now = Date.now()
  const row: IssueProject = {
    id: newIssueProjectId(),
    projectId: input.projectId,
    key,
    name,
    ...(input.description ? { description: input.description } : {}),
    status: input.status ?? "backlog",
    priority: input.priority ?? "none",
    ...(input.lead ? { lead: input.lead } : {}),
    ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
    ...(input.targetDate !== undefined ? { targetDate: input.targetDate } : {}),
    resources,
    ...(input.icon ? { icon: input.icon } : {}),
    createdAt: now,
    updatedAt: now,
  }
  await db.transaction("rw", db.issueProjects, async () => {
    for (const resource of resources) await assertRemoteContainerFree(row.id, resource)
    await db.issueProjects.add(row)
  })
  return row
}

/**
 * Refuse a resource whose remote container already syncs into another project
 * of any workspace (`remoteContainerOwners`). Call it inside the write's
 * transaction, so two binds made at once cannot both pass.
 */
async function assertRemoteContainerFree(
  issueProjectId: string,
  resource: IssueProjectResource
): Promise<void> {
  const id = remoteContainerId(resource)
  if (id === undefined) return
  const others = (await getDb().issueProjects.toArray()).filter((row) => row.id !== issueProjectId)
  const owner = remoteContainerOwners(others).get(id)
  if (owner) throw new RemoteContainerOwnedError(resourceLabel(resource), owner)
}

export async function getIssueProject(id: string): Promise<IssueProject | undefined> {
  return getDb().issueProjects.get(id)
}

export async function getIssueProjectByKey(key: string): Promise<IssueProject | undefined> {
  return getDb().issueProjects.where("key").equals(key.toUpperCase()).first()
}

export interface ListIssueProjectsQuery {
  /** Workspace scope. Omit to list across every workspace (settings/export). */
  projectId?: string
  statuses?: readonly IssueProjectStatus[]
}

export async function listIssueProjects(
  query: ListIssueProjectsQuery = {}
): Promise<IssueProject[]> {
  const db = getDb()
  const rows =
    query.projectId === undefined
      ? await db.issueProjects.toArray()
      : await db.issueProjects.where("projectId").equals(query.projectId).toArray()

  const filtered = query.statuses?.length
    ? rows.filter((row) => query.statuses!.includes(row.status))
    : rows
  return filtered.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
}

export interface IssueProjectUpdatePatch {
  name?: string
  description?: string
  status?: IssueProjectStatus
  priority?: IssuePriority
  lead?: IssueActor | null
  startDate?: number | null
  targetDate?: number | null
  icon?: string
  /** The platform children-done wakeup's default instruction. `null` or blank clears. */
  childrenDoneInstruction?: string | null
}

/**
 * Patch a project. `key` is deliberately absent — it is immutable, because
 * changing it would orphan every identifier already printed into commits,
 * chat messages and PR bodies.
 */
export async function updateIssueProject(
  id: string,
  patch: IssueProjectUpdatePatch
): Promise<void> {
  const db = getDb()
  // Read and write in one transaction: two edits of different fields made at
  // once (a person pausing while a sync moves the target date) would
  // otherwise each write back the row they read, and the later put would
  // silently undo the earlier edit.
  const reopened = await db.transaction("rw", db.issueProjects, async () => {
    const existing = await db.issueProjects.get(id)
    if (!existing) return false

    const next: IssueProject = { ...existing, updatedAt: Date.now() }
    if (patch.name !== undefined) next.name = patch.name.trim()
    if (patch.description !== undefined) next.description = patch.description
    if (patch.status !== undefined) next.status = patch.status
    if (patch.priority !== undefined) next.priority = patch.priority
    if (patch.icon !== undefined) next.icon = patch.icon
    if (patch.lead !== undefined) {
      if (patch.lead === null) delete next.lead
      else next.lead = patch.lead
    }
    if (patch.startDate !== undefined) {
      if (patch.startDate === null) delete next.startDate
      else next.startDate = patch.startDate
    }
    if (patch.targetDate !== undefined) {
      if (patch.targetDate === null) delete next.targetDate
      else next.targetDate = patch.targetDate
    }
    if (patch.childrenDoneInstruction !== undefined) {
      const text = patch.childrenDoneInstruction?.trim()
      if (!text) delete next.childrenDoneInstruction
      else if (text.length > ISSUE_WAKEUP_INSTRUCTION_MAX) {
        throw new Error(
          `A sub-issue instruction is limited to ${ISSUE_WAKEUP_INSTRUCTION_MAX} characters.`
        )
      } else next.childrenDoneInstruction = text
    }

    await db.issueProjects.put(next)
    return !isIssueProjectOpen(existing.status) && isIssueProjectOpen(next.status)
  })
  // Held wakeup inputs go out once the write committed: the executor re-reads
  // the project and would otherwise hold them again.
  if (reopened) releaseProjectWakeups(id)
}

/** Add a resource reference. Idempotent — re-adding the same target no-ops. */
export async function addIssueProjectResource(
  id: string,
  resource: IssueProjectResource,
  previous?: IssueProjectResource
): Promise<void> {
  if (resource.kind === "plugin") resource = pluginResourceForStorage(resource)
  const db = getDb()
  // One transaction per edit, for the same reason as `updateIssueProject`.
  await db.transaction("rw", db.issueProjects, async () => {
    const existing = await db.issueProjects.get(id)
    if (!existing) return
    if (previous) {
      if (!existing.resources.some((candidate) => sameResource(candidate, previous)))
        throw new Error("The resource being edited is no longer available")
      // An edit that turns one binding into another already on the project
      // would leave two rows for one target, which no removal can tell apart.
      if (
        !sameResource(previous, resource) &&
        existing.resources.some((candidate) => sameResource(candidate, resource))
      ) {
        throw new Error("That resource is already bound to this project")
      }
      // Editing a binding in place keeps whatever ownership it already has.
      if (!sameResource(previous, resource)) await assertRemoteContainerFree(id, resource)
      await db.issueProjects.put({
        ...existing,
        resources: existing.resources.map((candidate) =>
          sameResource(candidate, previous) ? resource : candidate
        ),
        updatedAt: Date.now(),
      })
      return
    }
    if (existing.resources.some((candidate) => sameResource(candidate, resource))) return
    await assertRemoteContainerFree(id, resource)
    await db.issueProjects.put({
      ...existing,
      resources: [...existing.resources, resource],
      updatedAt: Date.now(),
    })
  })
}

export async function removeIssueProjectResource(
  id: string,
  resource: IssueProjectResource
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.issueProjects, async () => {
    const existing = await db.issueProjects.get(id)
    if (!existing) return
    await db.issueProjects.put({
      ...existing,
      resources: existing.resources.filter((candidate) => !sameResource(candidate, resource)),
      updatedAt: Date.now(),
    })
  })
}

/**
 * One target, one binding. Identity is the resource's binding key — the same
 * key the sync engine reconciles under — so every kind is covered, including
 * the Lark tasklist and Bitable bindings, and a new kind cannot silently fall
 * outside it.
 */
function sameResource(a: IssueProjectResource, b: IssueProjectResource): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind === "plugin" && b.kind === "plugin" && a.providerId !== b.providerId) return false
  const key = resourceKey(a)
  return key !== "unavailable" && key === resourceKey(b)
}

/**
 * Delete a project and everything under it: its issues, their events, their
 * runs, and its identifier counter. One transaction, so a crash can't strand orphans.
 *
 * The key is released back to the pool, but its numbering is not: a future
 * project reusing that key continues past the last number this one printed
 * (`retireIssueCounter`), so an old `MERC-1` link finds nothing rather than
 * another issue.
 *
 * Issues that survive in other projects of the workspace lose their links to
 * the deleted rows, as `deleteIssue` does for one row: a child of a deleted
 * parent becomes top-level, a deleted blocker stops blocking, and a milestone
 * that went with the project no longer plans anything. A surviving parent
 * that lost a child has its sub-issue hand-off checked again.
 *
 * Refused with `IssueRunActiveError` while any of its issues has an active
 * run (see `assertNoActiveIssueRuns`).
 */
export async function deleteIssueProject(id: string): Promise<void> {
  const db = getDb()
  let deletedIssueIds: string[] = []
  let departures: ChildDeparture[] = []
  // Table array rather than positional args: Dexie's `transaction` overloads
  // stop at five tables, and the tombstone store is the sixth.
  await db.transaction(
    "rw",
    [
      db.issueProjects,
      db.issues,
      db.issueEvents,
      db.issueRuns,
      db.issueCycles,
      db.issueCounters,
      db.syncTombstones,
    ],
    async () => {
      const container = await db.issueProjects.get(id)
      const issues = await db.issues.where("issueProjectId").equals(id).toArray()
      const issueIds = issues.map((issue) => issue.id)
      // An engine still working one of these issues would be left running
      // with no row to stop or settle it: its run is cancelled first.
      await assertNoActiveIssueRuns(issueIds)
      deletedIssueIds = issueIds
      const deleted = new Set(issueIds)
      departures = issues.flatMap((issue) =>
        issue.parentId && !deleted.has(issue.parentId)
          ? [
              {
                parentId: issue.parentId,
                childId: issue.id,
                status: issue.status,
                ...(issue.stage !== undefined ? { stage: issue.stage } : {}),
              },
            ]
          : []
      )
      const eventIds = await deleteIssueEventsForIssues(issueIds)
      const runIds = await deleteIssueRunsForIssues(issueIds)
      // Cycles bound to this container go with it. Workspace-wide cycles (no
      // `issueProjectId`) stay: a team sprint outlives any one repository.
      const cycleIds = (await db.issueCycles
        .where("issueProjectId")
        .equals(id)
        .primaryKeys()) as string[]
      if (cycleIds.length > 0) await db.issueCycles.bulkDelete(cycleIds)
      await db.issues.bulkDelete(issueIds)
      await detachSurvivors(issueIds, cycleIds)
      if (container) await retireIssueCounter(id, container.key)
      await db.issueProjects.delete(id)
      // Every table this cascade touches is companion-synced, so each level
      // needs its own tombstone. Recording only the container would leave a
      // paired phone rendering its issues under something it no longer has,
      // and their trails and runs under issues that are themselves gone.
      const at = Date.now()
      await recordTombstones("issueProjects", [id], at)
      await recordTombstones("issues", issueIds, at)
      await recordTombstones("issueEvents", eventIds, at)
      await recordTombstones("issueRuns", runIds, at)
      await recordTombstones("issueCycles", cycleIds, at)
    }
  )
  cascadeIssueWakeups(deletedIssueIds)
  recheckParentsAfterDeparture(departures)
}

/**
 * Clear what the issues left behind point at once `deletedIssueIds` and
 * `deletedCycleIds` are gone. Inside the caller's transaction, after the
 * deletes, so only survivors are left to touch.
 */
async function detachSurvivors(
  deletedIssueIds: readonly string[],
  deletedCycleIds: readonly string[]
): Promise<void> {
  const db = getDb()
  const now = Date.now()
  if (deletedIssueIds.length > 0) {
    const gone = new Set(deletedIssueIds)
    await db.issues
      .where("parentId")
      .anyOf([...deletedIssueIds])
      .modify((row) => {
        delete row.parentId
        row.updatedAt = now
      })
    await db.issues
      .where("blockedBy")
      .anyOf([...deletedIssueIds])
      .modify((row) => {
        row.blockedBy = (row.blockedBy ?? []).filter((candidate) => !gone.has(candidate))
        row.updatedAt = now
      })
  }
  if (deletedCycleIds.length > 0) {
    await db.issues
      .where("cycleId")
      .anyOf([...deletedCycleIds])
      .modify((row) => {
        delete row.cycleId
        row.updatedAt = now
      })
  }
}

/**
 * Throw `IssueRunActiveError` while an agent still works on one of workspace
 * `projectId`'s issues.
 *
 * Removing a workspace takes the folders its agents work in, and with "delete
 * data" the run rows too, which would leave an engine working with nothing left
 * to settle or stop it through. So the person stops the run first, as for
 * deleting the issue or its project. Workspace removal asks this
 * before its first irreversible step; `deleteIssueDataForWorkspace` asks again
 * inside its transaction.
 */
export async function assertNoActiveIssueRunsInWorkspace(projectId: string): Promise<void> {
  const issueIds = (await getDb()
    .issues.where("projectId")
    .equals(projectId)
    .primaryKeys()) as string[]
  await assertNoActiveIssueRuns(issueIds)
}

/** The tables {@link moveIssueDataToWorkspace} writes, for the caller's transaction. */
export function issueWorkspaceTables(db: ReturnType<typeof getDb>) {
  return [db.issueProjects, db.issues, db.issueRuns, db.issueCycles]
}

/**
 * Hand a removed workspace's tracker to `landingId`: its containers, issues,
 * cycles and runs, whole, so every relation between them still holds. Keys and
 * numbers are unique across workspaces and stay as they are. A folder the
 * container linked was mounted on the workspace that goes, so that link goes.
 * Each row is stamped for the paired devices that pull it by `updatedAt`.
 * Runs in a transaction holding {@link issueWorkspaceTables}.
 */
export async function moveIssueDataToWorkspace(
  projectId: string,
  landingId: string,
  now: number,
  db: ReturnType<typeof getDb>
): Promise<void> {
  const rehome = (row: { projectId: string; updatedAt: number }) => {
    row.projectId = landingId
    row.updatedAt = Math.max(now, row.updatedAt + 1)
  }
  await db.issueProjects
    .where("projectId")
    .equals(projectId)
    .modify((row) => {
      rehome(row)
      row.resources = row.resources.filter((resource) => resource.kind !== "workspace-root")
    })
  await db.issues.where("projectId").equals(projectId).modify(rehome)
  await db.issueCycles.where("projectId").equals(projectId).modify(rehome)
  await db.issueRuns.where("projectId").equals(projectId).modify(rehome)
}

/**
 * Cascade every tracker row belonging to one WORKSPACE.
 *
 * `deleteIssueProject` already cascades a single container. Deleting the
 * workspace above it did not cascade at all — `deleteProjectRow` dropped the
 * `projects` row and stopped — so every container, issue, event and run in
 * that workspace survived as an orphan: unreachable (both consoles scope by
 * the workspace that no longer exists), un-deletable, still counted by the
 * `&key` uniqueness index, and still replicated to paired devices.
 *
 * A removal that keeps the workspace's contents (`detach`) moved its tracker
 * with them (`detachProjectContents`). What was filed after that follows here
 * instead of being deleted.
 *
 * Returns the container ids it removed so callers can log the blast radius.
 * Throws `IssueRunActiveError`, deleting nothing, while one of the workspace's
 * issues has a queued or running run.
 */
export async function deleteIssueDataForWorkspace(
  projectId: string,
  options: {
    deleteProjectRow?: boolean
    verifyProject?: (project: Project | undefined) => void
  } = {}
): Promise<string[]> {
  const scope = captureProjectRemovalScope(projectId)
  const db = getDb()
  let deletedIssueIds: string[] = []
  const removed = await db.transaction(
    "rw",
    [
      ...(options.deleteProjectRow ? [db.projects, db.sessions, db.scheduledTasks] : []),
      db.issueProjects,
      db.issues,
      db.issueEvents,
      db.issueRuns,
      db.issueCycles,
      db.issueCounters,
      db.syncTombstones,
    ],
    async () => {
      const containers = await db.issueProjects.where("projectId").equals(projectId).toArray()
      const containerIds = containers.map((row) => row.id)
      // By workspace, not by container: an issue whose `issueProjectId` was
      // already orphaned still carries this `projectId` and must go too.
      const issues = await db.issues.where("projectId").equals(projectId).toArray()
      const issueIds = issues.map((issue) => issue.id)
      // Checked again here, not only by the caller: a run claimed after the
      // caller's check would otherwise lose its row while its engine works on.
      await assertNoActiveIssueRuns(issueIds, db)
      // Workspace removal must commit its tracker, project and all paired
      // deletion markers together, before releasing scheduled wakeups.
      if (options.deleteProjectRow) {
        // A retry must not replay a destructive contents step on conversations
        // that arrived later. Keep the project and its tracker together.
        if (await db.sessions.where("projectId").equals(projectId).first()) {
          throw new Error(
            "Move the remaining conversations out of this workspace before retrying removal."
          )
        }
        // The persisted schedule plan predates the lease. A task could have
        // arrived between planning and admission, or while an older client ran.
        const remainingTask = await db.scheduledTasks
          .where("projectId")
          .equals(projectId)
          .filter((task) => !isOwnedElsewhere(parseStoredItemOwner(task.owner)))
          .first()
        if (remainingTask) {
          throw new Error(
            "Move the remaining schedules out of this workspace before retrying removal."
          )
        }
        const project = await db.projects.get(projectId)
        options.verifyProject?.(project)
        const removal = readRemovalMarker(project)
        if (project) {
          await recordTombstones("projects", [projectId], Date.now(), undefined, db)
          if (removal?.done.includes("contents")) {
            await db.syncTombstones.update(["projects", projectId], {
              projectRemovalMode: removal.mode,
            })
          }
          await db.projects.delete(projectId)
        }
        if (removal?.mode === "detach") {
          await moveIssueDataToWorkspace(projectId, DEFAULT_PROJECT_ID, Date.now(), db)
          scope.assertActive()
          return []
        }
      }
      deletedIssueIds = issueIds
      const eventIds = await deleteIssueEventsForIssues(issueIds, db)
      const runIds = await deleteIssueRunsForIssues(issueIds, db)
      const cycleIds = await deleteIssueCyclesForWorkspace(projectId, db)
      await db.issues.bulkDelete(issueIds)
      // The workspace's keys are free again; their numbering continues.
      for (const container of containers) await retireIssueCounter(container.id, container.key, db)
      await db.issueProjects.bulkDelete(containerIds)

      const at = Date.now()
      await recordTombstones("issueProjects", containerIds, at, undefined, db)
      await recordTombstones("issues", issueIds, at, undefined, db)
      await recordTombstones("issueEvents", eventIds, at, undefined, db)
      await recordTombstones("issueRuns", runIds, at, undefined, db)
      await recordTombstones("issueCycles", cycleIds, at, undefined, db)
      scope.assertActive()
      return containerIds
    }
  )
  cascadeIssueWakeups(deletedIssueIds, scope)
  return removed
}
