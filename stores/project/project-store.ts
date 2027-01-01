"use client"

/**
 * Project store — keeps the in-memory project list, the active project
 * pointer, and the per-project knowledge files / linked sessions / tags.
 *
 * Persistence: the authoritative model is the Dexie `projects` table
 * (`lib/db/projects.ts`; the active pointer lives on the `AppSettings`
 * singleton). `load()` hydrates from `getAllProjects` / `loadActiveProjectId`
 * (after `ensureDefaultProject`). A new row is written by `putProject`, an edit
 * is applied here and to the stored row alike by `changeProject`, and the
 * pointer goes through `persistActiveProjectId`; deleting a project cascades workspace-scoped rows
 * via `deleteProjectCascade` (`lib/db/project-scope.ts`, Dexie v86 isolation
 * column). The store is therefore an in-memory mirror, never a second source
 * of truth — a user-facing "Workspace" *is* a row of this table.
 *
 * The shape is dictated by `lib/plugin/api/project-api.ts` — every method
 * the plugin API calls is implemented here, and the field set on
 * `Project` matches the type exported from `@/types`.
 */

import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import { captureDatabaseScope, getDb, withDbReadRetry } from "@/lib/db/schema"

import { create } from "zustand"
import { nanoid } from "nanoid"
import type { Project, KnowledgeFile } from "@cognia/plugin-contract/types/plugin/_compat"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"
import { normalizeRoots, syncDerivedDirFields, rootsFromLegacy } from "@/lib/workspace/roots"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import {
  advanceProjectRemoval,
  assertProjectRemovalCurrent,
  captureProjectRemovalScope,
  WorkspaceChangedDuringRemovalError,
  changeProject,
  claimProjectRemovalLease,
  getAllProjects,
  loadActiveProjectId,
  putProject,
  deleteProjectRow,
  persistActiveProjectId,
  releaseProjectRemoval,
} from "@/lib/db/projects"
import {
  assertWorkspaceAppsConfirmed,
  deleteProjectCascade,
  detachProjectContents,
  ensureDefaultProject,
  retryProjectCleanup,
} from "@/lib/db/project-scope"
import type { ProjectCleanupStep, ProjectRemovalMode } from "@/lib/db/project-scope"
import { DEFAULT_PROJECT_ID, DefaultWorkspaceError } from "@/lib/db/project-defaults"
import {
  applyWorkspaceScheduleRebind,
  planWorkspaceScheduleRebind,
  sameSchedulePlan,
  type ScheduleRebindResult,
} from "@/lib/workspace/rebind-workspace-schedules"
import {
  holdAutoReplies,
  listAutoReplies,
  moveWorkspaceBots,
} from "@/lib/workspace/removed-workspace-automation"
import { releaseProjectPortLeases } from "@/lib/task-workspace/execution-port-lease"
import {
  fenceWorkspaceForRemoval,
  WorkspaceRemovalInProgressError,
} from "@/lib/workspace/workspace-removal-fence"
import {
  currentRemovalLeaseOwnerId,
  metadataWithRemovalMarker,
  projectContentsRemoved,
  readRemovalMarker,
  REMOVAL_LEASE_TTL_MS,
  WorkspaceBusyError,
  WorkspaceRemovalIncompleteError,
  WorkspaceSchedulesChangedError,
  type ProjectRemovalMarker,
  type ProjectRemovalStage,
  type RemovalConfirmation,
} from "@/lib/workspace/workspace-removal"

export interface CreateProjectOptions {
  /**
   * Keep an id the workspace already has elsewhere: a copy of another
   * device's workspace made on an always-on host (ADR-0224 A11).
   */
  id?: string
  name?: string
  description?: string
  systemPrompt?: string
  tags?: string[]
  /** Explicit roots; takes precedence over rootDir/additionalDirs when provided. */
  roots?: WorkspaceRoot[]
  rootDir?: string
  additionalDirs?: string[]
  metadata?: Record<string, unknown>
  repository?: Project["repository"]
  /** `Project.defaultCharacterId`: the agent new conversations here start as. */
  defaultCharacterId?: string
  /** `Project.defaultEnvironmentId`, for a workspace that arrives with its environments. */
  defaultEnvironmentId?: string
}

/** What a finished removal did that the person should hear about. */
export interface ProjectRemovalSummary {
  mode: ProjectRemovalMode
  /** Each schedule the removal settled, with what happened to it. */
  schedules: ScheduleRebindResult[]
  /** The conversations whose share links the person asked to revoke once it is gone. */
  revokeShareLinksOf: readonly string[]
}

export type ProjectUpdates = Partial<
  Omit<Project, "id" | "createdAt" | "updatedAt" | "lastAccessedAt">
>

/** New values, or how to derive them from the row as it is stored. */
export type ProjectEdit = ProjectUpdates | ((current: Project) => ProjectUpdates)

interface ProjectState {
  projects: Project[]
  activeProjectId: string | null
  /** True once `load()` has hydrated from Dexie (or determined none is available). */
  loaded: boolean
  /** The in-memory fallback is usable, but persisted workspaces still need a retry. */
  loadFailed: boolean

  /** Hydrate the project list + active pointer from Dexie. Idempotent. */
  load: () => Promise<void>

  /**
   * Re-read the persisted workspace list after someone else wrote it.
   *
   * `load()` returns early once `loaded` is true, which is right for a boot
   * hydrator and wrong for companion sync: `projects` is mirrored from the
   * Host, and without this the rows landed in Dexie and stayed invisible to
   * the switcher until the app was restarted. Locally-created rows that have
   * not been persisted yet are kept, and the active pointer is left alone
   * because it is device-local.
   */
  adoptPersistedProjects: (persisted: Project[]) => void

  /** Create a project, append it to the list, and return it. Pure: does NOT auto-activate. */
  createProject: (options: CreateProjectOptions) => Project
  /**
   * `createProject` for a caller that reports success: resolves once the row is
   * written and rejects when that write fails, taking the row back out of the
   * list. Rejects before `load()` has hydrated the store.
   */
  createProjectDurably: (options: CreateProjectOptions) => Promise<Project>
  updateProject: (id: string, updates: ProjectUpdates) => void
  /**
   * `updateProject` for a caller that reports success: resolves once the row
   * is written to the database and rejects when that write fails, putting the
   * previous row back in memory (unless something changed it meanwhile).
   * Rejects for an unknown id, or before `load()` has hydrated the store.
   * An edit that adds to or takes from a value passes a function, so two of
   * them at once both count.
   *
   * Archiving (`isArchived: true`) is an update like any other, with two rules
   * that hold for every caller: Default is refused (`DefaultWorkspaceError`),
   * and the active pointer leaves the workspace once it is archived.
   */
  updateProjectDurably: (id: string, updates: ProjectEdit) => Promise<Project>
  /**
   * Remove a workspace. `"detach"` (the default) hands its contents to Default;
   * `"delete-data"` destroys them. Removing a workspace is not the same
   * decision as destroying the conversations that were in it, so the caller
   * has to say which one it means. Default itself is refused, and removing the
   * active workspace makes Default active.
   *
   * `confirmation` is what the person was shown. "delete-data" is refused with
   * `WorkspaceAppsUnconfirmedError` when an app it would uninstall is not in
   * it, and a schedule plan that no longer holds with
   * `WorkspaceSchedulesChangedError`. Nothing changed in either case. A caller
   * that showed no plan passes none, and the schedules follow the mode.
   *
   * Refused with `WorkspaceBusyError` (nothing changed) while a conversation
   * of the workspace runs or is frozen for a handoff, and with
   * `IssueRunActiveError` while an agent works on one of its issues. Once it
   * has started committing it records each stage on the row
   * (`lib/workspace/workspace-removal.ts`); a stage that fails, or cleanup it
   * could not finish, rejects with `WorkspaceRemovalIncompleteError` and the
   * row stays with that record. Calling it again finishes what is left, in
   * the mode the contents were settled with.
   */
  deleteProject: (
    id: string,
    mode?: ProjectRemovalMode,
    confirmation?: RemovalConfirmation
  ) => Promise<ProjectRemovalSummary | undefined>
  /**
   * Work in this workspace. `false` when it was refused, because the workspace
   * is archived or being removed: nothing changed, so a caller that goes on to
   * open something in it must stop too.
   */
  setActiveProject: (id: string | null) => boolean

  /** Durable, as `updateProjectDurably` is: each resolves once the file is saved. */
  addKnowledgeFile: (
    projectId: string,
    file: Omit<KnowledgeFile, "id" | "createdAt" | "updatedAt">
  ) => Promise<KnowledgeFile>
  /** A file that is not there any more is already removed. */
  removeKnowledgeFile: (projectId: string, fileId: string) => Promise<void>
  updateKnowledgeFile: (projectId: string, fileId: string, content: string) => Promise<void>

  addSessionToProject: (projectId: string, sessionId: string) => void
  removeSessionFromProject: (projectId: string, sessionId: string) => void
}

function nowDate(): Date {
  return new Date()
}

/** A new workspace row from `options`, not yet in the store. */
function buildProject(options: CreateProjectOptions): Project {
  const now = nowDate()
  const roots =
    options.roots != null
      ? normalizeRoots(options.roots)
      : rootsFromLegacy(options.rootDir, options.additionalDirs)
  const base: Project = {
    id: options.id ?? `project-${nanoid()}`,
    name: options.name?.trim() || "New Project",
    description: options.description,
    customInstructions: options.systemPrompt,
    roots,
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    tags: options.tags ? [...options.tags] : undefined,
    isArchived: false,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: now,
    metadata: options.metadata,
    ...(options.repository ? { repository: options.repository } : {}),
    ...(options.defaultCharacterId ? { defaultCharacterId: options.defaultCharacterId } : {}),
    ...(options.defaultEnvironmentId ? { defaultEnvironmentId: options.defaultEnvironmentId } : {}),
  }
  // syncDerivedDirFields owns rootDir/additionalDirs — they mirror `roots`.
  const project = syncDerivedDirFields(base)
  return project
}

/** `project` with `updates` merged in, as a new row stamped `at`. */
function withUpdates(project: Project, updates: ProjectUpdates, at: Date): Project {
  // Every other workspace's contents land in Default when it is removed.
  if (project.id === DEFAULT_PROJECT_ID && updates.isArchived) {
    throw new DefaultWorkspaceError("archived")
  }
  // What it held has left, and only its row is still to go: a file added now
  // would go with it, and restoring it would bring nothing back.
  if (
    (updates.isArchived !== undefined || updates.knowledgeBase) &&
    projectContentsRemoved(project)
  ) {
    throw new WorkspaceRemovalInProgressError(project.id)
  }
  const merged: Project = { ...project, ...updates, updatedAt: at }
  if ("metadata" in updates) {
    // An unfinished removal's record is the removal's own to write.
    merged.metadata = metadataWithRemovalMarker(updates.metadata, readRemovalMarker(project))
  }
  if (updates.roots != null) {
    merged.roots = normalizeRoots(updates.roots)
  } else if (updates.rootDir !== undefined || updates.additionalDirs !== undefined) {
    // Legacy-shape update: rebuild roots from the (possibly partial) mirrors.
    merged.roots = rootsFromLegacy(
      updates.rootDir !== undefined ? updates.rootDir : project.rootDir,
      updates.additionalDirs !== undefined ? updates.additionalDirs : project.additionalDirs
    )
  }
  return syncDerivedDirFields(merged)
}

/** `project` with `sessionIds` as its roster, stamped `at`. */
function withRoster(project: Project, sessionIds: string[], at: Date): Project {
  return { ...project, sessionIds, sessionCount: sessionIds.length, updatedAt: at }
}

function isSelectable(project: Project) {
  return !project.isArchived && !projectContentsRemoved(project)
}

/**
 * The workspace to make active when `excludeId` stops being usable (removed,
 * archived, gone from the Host): the most recently used live one, else none.
 */
export function pickFallbackActiveProject(
  projects: readonly Project[],
  excludeId?: string | null
): Project | null {
  return (
    [...projects]
      .filter((p) => p.id !== excludeId && isSelectable(p))
      .sort((a, b) => +new Date(b.lastAccessedAt ?? 0) - +new Date(a.lastAccessedAt ?? 0))[0] ??
    null
  )
}

function projectStoreScopeKey(): string {
  const { databaseName, databaseEpoch } = captureDatabaseScope()
  return JSON.stringify([getRuntimeTargetScopeKey(), databaseName, databaseEpoch])
}

export const useProjectStore = create<ProjectState>((set, get) => {
  let loadedScope: string | undefined
  // Rows that may be missing from the table without having been deleted:
  // created before `load()` hydrated, or with their first write in flight (F11).
  const pendingWrites = new Map<string, number>()
  const markPending = (id: string) => pendingWrites.set(id, (pendingWrites.get(id) ?? 0) + 1)
  const settlePending = (id: string) => {
    const left = (pendingWrites.get(id) ?? 1) - 1
    if (left > 0) pendingWrites.set(id, left)
    else pendingWrites.delete(id)
  }
  const writeNewRow = (row: Project): Promise<void> => {
    markPending(row.id)
    return putProject(row).finally(() => settlePending(row.id))
  }
  /** Put `row` where `shown` is, unless something newer took its place. */
  const replaceRow = (shown: Project, row: Project): void =>
    set((state) => ({ projects: state.projects.map((p) => (p === shown ? row : p)) }))
  /** Change one row in memory. The row after it, or `undefined` for an unknown id. */
  const changeRow = (id: string, change: (row: Project) => Project): Project | undefined => {
    const current = get().projects.find((p) => p.id === id)
    if (!current) return undefined
    const next = change(current)
    if (next !== current) replaceRow(current, next)
    return next
  }
  // The same change, made to the stored row without waiting for it. Nothing is
  // stored before `load()` has hydrated: a workspace created by then is written
  // by it, with the changes made since.
  const persistChange = (id: string, change: (row: Project) => Project): void => {
    if (get().loaded) void changeProject(id, change).catch(() => {})
  }
  // The active pointer must name a live workspace: one that exists and is not
  // archived. A workspace deleted or archived elsewhere (the Host, another
  // window) used to leave it naming nothing, and a restart restored the
  // dangling id. Lands on the most recently used live one, else Default.
  const repairActivePointer = async (isCurrent: () => boolean = () => true): Promise<void> => {
    const { activeProjectId, projects, loaded } = get()
    if (!loaded || !activeProjectId) return
    const active = projects.find((p) => p.id === activeProjectId)
    if (active && isSelectable(active)) return
    let next = pickFallbackActiveProject(projects, activeProjectId)
    if (!next) {
      next = await ensureDefaultProject().catch(() => null)
      if (!next || !isCurrent()) return
      if (!get().projects.some((p) => p.id === next!.id)) {
        set((state) => ({ projects: [...state.projects, next!] }))
      }
    }
    if (get().activeProjectId !== activeProjectId) return
    set({ activeProjectId: next.id })
    void persistActiveProjectId(next.id).catch(() => {})
    getPluginEventHooks().dispatchProjectSwitch(next.id, activeProjectId)
  }
  const persistActive = (id: string | null): void => {
    if (!get().loaded) return
    void persistActiveProjectId(id).catch(() => {})
  }
  /** Change one row, in memory and then in the database, or put it back and reject. */
  const writeDurably = async (id: string, change: (row: Project) => Project): Promise<Project> => {
    if (!get().loaded) throw new Error("Workspaces are not loaded yet.")
    const previous = get().projects.find((p) => p.id === id)
    if (!previous) throw new Error(`Workspace ${id} not found`)
    const shown = changeRow(id, change)!
    try {
      // The row as it is stored, with what this copy of it had not seen yet.
      const stored = await changeProject(id, change)
      replaceRow(shown, stored)
      return stored
    } catch (error) {
      replaceRow(shown, previous)
      throw error
    }
  }

  // Show a row the removal just wrote. The table stays the authority: the
  // store's own subscription replaces this object with an equal one at will, so
  // nothing here may be compared by identity.
  const showRow = (row: Project): void =>
    set((state) => ({ projects: state.projects.map((p) => (p.id === row.id ? row : p)) }))

  /**
   * The removal itself, stage by stage (F03, F27, F28). Returns the fallback
   * workspace once the row is deleted, and what happened to its schedules;
   * see `deleteProject` for the contract.
   */
  const removeProjectInStages = async (
    project: Project,
    requestedMode: ProjectRemovalMode,
    confirmation: RemovalConfirmation,
    scope: ReturnType<typeof captureProjectRemovalScope>
  ): Promise<{ fallback: Project; summary: ProjectRemovalSummary }> => {
    const id = project.id
    // The fence comes first: from here on no write can start a turn, append
    // a message, move a conversation in or freeze a handoff in this workspace,
    // so the checks below cannot be outrun.
    const release = fenceWorkspaceForRemoval(id)
    try {
      const { assertNoActiveIssueRunsInWorkspace } = await import("@/lib/db/issue-projects")
      const [{ listWorkspaceSessions }, { getExecutionBroker }] = await Promise.all([
        import("@/lib/db/sessions"),
        import("@/lib/execution/broker"),
      ])
      scope.assertActive()
      // Either mode takes the folders the workspace's agents work in. A run an
      // agent is still on is refused here, before anything moves.
      await assertNoActiveIssueRunsInWorkspace(id)
      const sessions = (await listWorkspaceSessions(id)).filter((s) => s.projectId === id)
      // The broker rather than a store slice: a conversation with no open
      // pane keeps running in the background.
      const broker = getExecutionBroker()
      if (sessions.some((s) => broker.hasActiveSession(s.id))) {
        throw new WorkspaceBusyError(id, "session-running")
      }
      if (sessions.some((s) => s.handoffLock)) throw new WorkspaceBusyError(id, "session-locked")

      // The row as it is stored: the plan below turns on whether it is archived.
      const stored = (await getDb().projects.get(id)) ?? project
      const contentsSettled = projectContentsRemoved(stored)
      if (requestedMode === "delete-data" && !contentsSettled) {
        await assertWorkspaceAppsConfirmed(
          id,
          sessions.map((s) => s.id),
          confirmation.installIds ?? []
        )
      }

      // Pre-compute the schedule plan outside the Dexie transaction (it reads
      // the scheduler store) only when contents are not already settled; if a
      // persisted retry already settled `contents`, the atomic claim below
      // preserves that attempt's mode and schedule plan.
      const plannedSchedules = contentsSettled
        ? []
        : await planWorkspaceScheduleRebind(
            stored,
            requestedMode,
            sessions.map((s) => s.id)
          )
      if (
        !contentsSettled &&
        confirmation.schedules &&
        !sameSchedulePlan(confirmation.schedules, plannedSchedules)
      ) {
        throw new WorkspaceSchedulesChangedError(id)
      }
      const freshLease = () => ({
        ownerId: currentRemovalLeaseOwnerId,
        expiresAt: Date.now() + REMOVAL_LEASE_TTL_MS,
      })
      const buildInitialMarker = (base: Project): ProjectRemovalMarker => {
        const previous = readRemovalMarker(base)
        // Once the contents are settled the mode is decided: what moved to
        // Default cannot afterwards be deleted "with the workspace".
        if (previous?.done.includes("contents")) {
          return { ...previous, lease: freshLease(), failure: undefined }
        }
        // Archived or restored since the plan was made, its schedules would be
        // stopped, or left running, against what the plan says.
        if (Boolean(base.isArchived) !== Boolean(stored.isArchived)) {
          throw new WorkspaceSchedulesChangedError(id)
        }
        return {
          mode: requestedMode,
          startedAt: previous?.startedAt ?? Date.now(),
          done: [],
          schedules: plannedSchedules,
          ...(previous?.uninstalledApps ? { uninstalledApps: previous.uninstalledApps } : {}),
          ...(confirmation.revokeShareLinksOf?.length
            ? { revokeShareLinksOf: [...confirmation.revokeShareLinksOf] }
            : {}),
          residue: [],
          lease: freshLease(),
        }
      }
      // F27 / X11: atomically check foreign leases and persist ours inside one
      // Dexie `rw` transaction so two processes/tabs cannot both pass the check.
      let marker!: ProjectRemovalMarker
      let expected: Project
      scope.assertActive()
      markPending(id)
      try {
        expected = await claimProjectRemovalLease(
          id,
          (persisted) => {
            marker = buildInitialMarker(persisted)
            return marker
          },
          project
        )
      } finally {
        settlePending(id)
      }
      scope.assertActive()
      showRow(expected)
      const mode = marker.mode
      const leased = (next: ProjectRemovalMarker) => ({ ...next, lease: freshLease() })
      const adopt = (next: ProjectRemovalMarker, row: Project) => {
        scope.assertActive()
        marker = next
        expected = row
        showRow(row)
      }
      const step = async (next: ProjectRemovalMarker) => {
        scope.assertActive()
        const leasedNext = leased(next)
        adopt(leasedNext, await advanceProjectRemoval(expected, leasedNext))
      }
      // The contents stage commits its data and its record in one transaction,
      // so no failure can leave the contents moved and the record silent.
      const settleContents = async (
        run: (settle: (owed: ProjectCleanupStep[]) => Promise<void>) => Promise<void>
      ) => {
        let settled: { next: ProjectRemovalMarker; row: Project } | undefined
        await run(async (residue) => {
          scope.assertActive()
          const next = leased({ ...marker, done: [...marker.done, "contents"], residue })
          settled = { next, row: await advanceProjectRemoval(expected, next) }
        })
        if (settled) adopt(settled.next, settled.row)
      }
      let stage: ProjectRemovalStage = "contents"
      try {
        // Native histories must be removed before their durable references.
        let fallback = await ensureDefaultProject({ ...scope, db: getDb() })
        scope.assertActive()
        if (!marker.done.includes("contents")) {
          if (mode === "delete-data") {
            let residue: ProjectCleanupStep[] = []
            await settleContents(async (settle) => {
              const result = await deleteProjectCascade(
                id,
                confirmation.installIds,
                async ({ installId, displayName }) => {
                  const { loadPort } = await import("@/lib/modules/ports")
                  const port = await loadPort("artifact-installs")
                  scope.assertActive()
                  if (!port) throw new Error("Installed apps cannot be uninstalled on this device.")
                  await port.uninstallForDeletion([installId])
                  await step({
                    ...marker,
                    uninstalledApps: [...(marker.uninstalledApps ?? []), displayName],
                  })
                },
                settle
              )
              residue = result.residue
            })
            // The transaction recorded every cleanup step as owed.
            await step({ ...marker, residue })
          } else {
            // Default is not archived, so what the archive kept from answering
            // is set to reply by hand as it moves there.
            const replies = expected.isArchived ? await listAutoReplies(sessions) : []
            await settleContents(async (settle) => {
              fallback = await detachProjectContents(id, async () => {
                await holdAutoReplies(replies)
                await settle(marker.residue)
              })
            })
            // It holds the workspace's knowledge files now. A write of the row
            // as it was before would drop them again.
            showRow(fallback)
          }
        } else if (marker.residue.length > 0) {
          stage = "cleanup"
          await step({ ...marker, residue: await retryProjectCleanup(id, marker.residue) })
        }
        if (!marker.done.includes("schedules")) {
          stage = "schedules"
          await moveWorkspaceBots(id, fallback.id, expected.isArchived === true, scope)
          // Schedules live outside the scoped tables; without this they keep a
          // dangling id and vanish from every workspace's list.
          const scheduleResults = await applyWorkspaceScheduleRebind(
            marker.schedules,
            id,
            mode === "detach" ? fallback.id : null,
            undefined,
            scope
          )
          await step({ ...marker, done: [...marker.done, "schedules"], scheduleResults })
        }
        await assertProjectRemovalCurrent(expected)
        scope.assertActive()
        if (!marker.done.includes("ports")) {
          stage = "ports"
          await releaseProjectPortLeases(id, undefined, expected, scope)
          await step({ ...marker, done: [...marker.done, "ports"] })
        }
        if (marker.residue.length > 0) {
          stage = "cleanup"
          throw new Error(`cleanup left: ${marker.residue.join(", ")}`)
        }
        stage = "row"
        scope.assertActive()
        await deleteProjectRow(id, expected)
        return {
          fallback,
          summary: {
            mode,
            schedules: marker.scheduleResults ?? [],
            revokeShareLinksOf: marker.revokeShareLinksOf ?? [],
          },
        }
      } catch (error) {
        scope.assertActive()
        const { lease: _released, ...withoutLease } = marker
        const failed: ProjectRemovalMarker = {
          ...withoutLease,
          failure: {
            stage,
            message: error instanceof Error ? error.message : String(error),
            at: Date.now(),
          },
        }
        const stopped = await releaseProjectRemoval(
          id,
          currentRemovalLeaseOwnerId,
          failed.failure!
        ).catch(() => undefined)
        if (stopped && scope.isActive()) showRow(stopped)
        throw new WorkspaceRemovalIncompleteError(id, failed, { cause: error })
      }
    } finally {
      release()
    }
  }

  return {
    projects: [],
    activeProjectId: null,
    loaded: false,
    loadFailed: false,

    load: async () => {
      const scope = projectStoreScopeKey()
      if (
        get().loaded &&
        !get().loadFailed &&
        (loadedScope === undefined || loadedScope === scope)
      ) {
        loadedScope = scope
        return
      }
      const changedScope = loadedScope !== undefined && loadedScope !== scope
      const previousActiveId = get().activeProjectId
      loadedScope = scope
      if (changedScope) {
        // Only restore the prior selection after this Host confirms membership.
        set({ projects: [], activeProjectId: null, loaded: false, loadFailed: false })
      } else if (get().loadFailed) set({ loaded: false, loadFailed: false })
      const isCurrent = () => loadedScope === scope && projectStoreScopeKey() === scope
      try {
        const [persisted, persistedActiveId] = await withDbReadRetry(() =>
          Promise.all([getAllProjects(), loadActiveProjectId()])
        )
        // Merge rather than overwrite: a project created or activated before
        // this async hydration resolved lives only in memory (persist() was
        // gated on `loaded`). In-memory rows win on id conflicts, and any row
        // that isn't yet persisted is flushed below so it survives a reload.
        if (!isCurrent()) return
        const inMemory = get().projects
        const preloadActiveId = changedScope
          ? persisted.some((project) => project.id === previousActiveId)
            ? previousActiveId
            : null
          : get().activeProjectId
        let activeProjectId = preloadActiveId ?? persistedActiveId
        let fallbackProject: Project | null = null
        if (!activeProjectId) {
          fallbackProject = await ensureDefaultProject()
          if (!isCurrent()) return
          activeProjectId = fallbackProject.id
        }
        const persistedWithFallback =
          fallbackProject && !persisted.some((project) => project.id === fallbackProject.id)
            ? [...persisted, fallbackProject]
            : persisted
        const byId = new Map(persistedWithFallback.map((p) => [p.id, p]))
        const pending = inMemory.filter((p) => !byId.has(p.id))
        for (const p of inMemory) byId.set(p.id, p)
        set({ projects: [...byId.values()], activeProjectId, loaded: true, loadFailed: false })

        // Flush mutations made while the gate was closed. The pre-load marks
        // are replaced by the writes' own.
        for (const p of pending) {
          pendingWrites.delete(p.id)
          void writeNewRow(p).catch(() => {})
        }
        if (preloadActiveId && preloadActiveId !== persistedActiveId) {
          void persistActiveProjectId(preloadActiveId).catch(() => {})
        }
        await repairActivePointer(isCurrent)
      } catch {
        // No persistence available (web/test without indexedDB) — still mark
        // loaded so the store works in-memory.
        if (isCurrent()) set({ loaded: true, loadFailed: true })
      }
    },

    adoptPersistedProjects: (persisted) => {
      const byId = new Map(persisted.map((project) => [project.id, project]))
      // An in-memory row whose write has not landed must survive the merge, or
      // a workspace created seconds ago disappears on the next pull. Any other
      // row missing from the table was deleted there (a Host tombstone,
      // another window) and goes (F11).
      for (const project of get().projects) {
        if (!byId.has(project.id) && pendingWrites.has(project.id)) byId.set(project.id, project)
      }
      set({ projects: [...byId.values()] })
      void repairActivePointer()
    },

    createProject: (options) => {
      if (!get().loaded && get().projects.length === 0) loadedScope = projectStoreScopeKey()
      const project = buildProject(options)
      set((state) => ({ projects: [...state.projects, project] }))
      if (get().loaded) void writeNewRow(project).catch(() => {})
      else markPending(project.id)
      void getPluginEventHooks().dispatchProjectCreate(project)
      return project
    },

    createProjectDurably: async (options) => {
      if (!get().loaded) throw new Error("Workspaces are not loaded yet.")
      const project = buildProject(options)
      set((state) => ({ projects: [...state.projects, project] }))
      try {
        await writeNewRow(project)
      } catch (error) {
        set((state) => ({ projects: state.projects.filter((p) => p !== project) }))
        throw error
      }
      void getPluginEventHooks().dispatchProjectCreate(project)
      return project
    },

    updateProject: (id, updates) => {
      const at = nowDate()
      const change = (row: Project) => withUpdates(row, updates, at)
      const updated = changeRow(id, change)
      if (!updated) return
      persistChange(id, change)
      void getPluginEventHooks().dispatchProjectUpdate(updated, updates as Partial<Project>)
    },

    updateProjectDurably: async (id, change) => {
      const at = nowDate()
      let updates: ProjectUpdates = {}
      const updated = await writeDurably(id, (row) => {
        updates = typeof change === "function" ? change(row) : change
        return withUpdates(row, updates, at)
      })
      void getPluginEventHooks().dispatchProjectUpdate(updated, updates as Partial<Project>)
      if (updates.isArchived) await repairActivePointer()
      return updated
    },

    deleteProject: async (id, mode = "detach", confirmation = {}) => {
      // Default is where every other workspace's contents land when it is
      // removed. `detachProjectContents` already refuses it; refusing here too
      // keeps "delete-data" from emptying the one workspace that must exist.
      if (id === DEFAULT_PROJECT_ID) {
        throw new DefaultWorkspaceError("removed")
      }
      const project = get().projects.find((item) => item.id === id)
      if (!project) return
      if (loadedScope !== undefined && loadedScope !== projectStoreScopeKey()) {
        throw new WorkspaceChangedDuringRemovalError(id)
      }
      const scope = captureProjectRemovalScope(id)
      let fallback: Project | null = null
      let summary: ProjectRemovalSummary | undefined
      if (get().loaded) {
        ;({ fallback, summary } = await removeProjectInStages(project, mode, confirmation, scope))
      } else {
        await releaseProjectPortLeases(id, undefined, project, scope)
        if (get().projects.find((item) => item.id === id) !== project) {
          throw new WorkspaceChangedDuringRemovalError(id)
        }
      }
      scope.assertActive()
      const previouslyActive = get().activeProjectId === id
      const nextActiveId = previouslyActive ? (fallback?.id ?? null) : get().activeProjectId
      set((state) => {
        const remaining = state.projects.filter((item) => item.id !== id)
        return {
          // `ensureDefaultProject` may have just created the row; the switcher
          // must be able to show the workspace that is now active.
          projects:
            fallback && !remaining.some((item) => item.id === fallback.id)
              ? [...remaining, fallback]
              : remaining,
          activeProjectId: nextActiveId,
        }
      })
      if (previouslyActive) {
        // Removing the active workspace used to leave NOTHING active: the
        // conversation list scoped to null showed nothing and the mobile chip
        // disappeared until a restart. It lands where the contents went.
        persistActive(nextActiveId)
        getPluginEventHooks().dispatchProjectSwitch(nextActiveId, id)
      }
      void getPluginEventHooks().dispatchProjectDelete(id)
      return summary
    },

    setActiveProject: (id) => {
      const previousProjectId = get().activeProjectId
      if (id === null) {
        set({ activeProjectId: null })
        persistActive(null)
        getPluginEventHooks().dispatchProjectSwitch(null, previousProjectId)
        return true
      }
      const at = nowDate()
      const target = get().projects.find((p) => p.id === id)
      if (target && !isSelectable(target)) return false
      if (!target) {
        // An id chosen before the list hydrated is an intent: `load()` keeps it
        // if the workspace exists, and repairs it if not. Once hydrated, an
        // unknown id is a shared workspace whose conversation is being opened
        // without a folder here. It may be on screen, but it is never written:
        // the persisted pointer is what new rows are attributed to, and it must
        // name a workspace this device has (W04).
        set({ activeProjectId: id })
        getPluginEventHooks().dispatchProjectSwitch(id, previousProjectId)
        return true
      }
      const opened = (row: Project): Project => ({ ...row, lastAccessedAt: at })
      set({ activeProjectId: id })
      changeRow(id, opened)
      persistActive(id)
      persistChange(id, opened)
      getPluginEventHooks().dispatchProjectSwitch(id, previousProjectId)
      return true
    },

    addKnowledgeFile: async (projectId, file) => {
      const now = nowDate()
      const added: KnowledgeFile = {
        id: `kbfile-${nanoid()}`,
        ...file,
        createdAt: now,
        updatedAt: now,
      }
      await writeDurably(projectId, (row) =>
        withUpdates(row, { knowledgeBase: [...(row.knowledgeBase ?? []), added] }, now)
      )
      void getPluginEventHooks().dispatchKnowledgeFileAdd(projectId, added)
      return added
    },

    removeKnowledgeFile: async (projectId, fileId) => {
      const at = nowDate()
      let removed = false
      await writeDurably(projectId, (row) => {
        const knowledgeBase = (row.knowledgeBase ?? []).filter((f) => f.id !== fileId)
        removed = knowledgeBase.length !== (row.knowledgeBase ?? []).length
        return removed ? withUpdates(row, { knowledgeBase }, at) : row
      })
      if (removed) getPluginEventHooks().dispatchKnowledgeFileRemove(projectId, fileId)
    },

    updateKnowledgeFile: async (projectId, fileId, content) => {
      const at = nowDate()
      let edited = false
      const updated = await writeDurably(projectId, (row) => {
        const files = row.knowledgeBase ?? []
        const existing = files.find((f) => f.id === fileId)
        if (!existing) throw new Error(`Knowledge file ${fileId} not found`)
        edited = existing.content !== content
        if (!edited) return row
        const next: KnowledgeFile = {
          ...existing,
          content,
          size: content.length,
          updatedAt: at,
          // A text edit invalidates the old embedding projection and
          // physical page/section ranges. Readers backfill text trees.
          embeddableContent: undefined,
          structure: undefined,
          pageCount: undefined,
        }
        return withUpdates(
          row,
          { knowledgeBase: files.map((f) => (f === existing ? next : f)) },
          at
        )
      })
      if (!edited) return
      const { knowledgeBase } = updated
      void getPluginEventHooks().dispatchProjectUpdate(updated, { knowledgeBase })
    },

    addSessionToProject: (projectId, sessionId) => {
      const at = nowDate()
      const link = (row: Project) =>
        row.sessionIds.includes(sessionId)
          ? row
          : withRoster(row, [...row.sessionIds, sessionId], at)
      const before = get().projects.find((p) => p.id === projectId)
      const linked = changeRow(projectId, link)
      if (!linked || linked === before) return
      persistChange(projectId, link)
      getPluginEventHooks().dispatchSessionLinked(projectId, sessionId)
    },

    removeSessionFromProject: (projectId, sessionId) => {
      const at = nowDate()
      const unlink = (row: Project) =>
        row.sessionIds.includes(sessionId)
          ? withRoster(
              row,
              row.sessionIds.filter((id) => id !== sessionId),
              at
            )
          : row
      const before = get().projects.find((p) => p.id === projectId)
      const unlinked = changeRow(projectId, unlink)
      if (!unlinked || unlinked === before) return
      persistChange(projectId, unlink)
      getPluginEventHooks().dispatchSessionUnlinked(projectId, sessionId)
    },
  }
})
