/**
 * The workspace manager's writes, routed the way the conversation list's are
 *: written here when this device is its own Host, sent to the Host as a
 * HostState intent (`project.update` / `project.archive` / `project.remove`)
 * when it is a paired client.
 *
 * A paired client's `projects` rows are the Host's, brought down by table
 * sync. A local write to one changed nothing the Host or any other device
 * sees, and the next sync of that row put it back. Sent, nothing is written
 * here: the Host carries the change out, and the result reaches this device
 * through `projects` table sync, or comes back as a refusal the person is told
 * about (`lib/sync/host-state-intent-settlement.ts`). A Host too old to know
 * the intents says so before anything is queued (`HostStateActionNotOfferedError`).
 *
 * Only the fields the wire carries are sent (what the manager edits). An
 * update that names any other field is written locally, as before.
 */

import type {
  AllowedHostStateIntent,
  HostStateProjectChanges,
  HostStateProjectRoot,
} from "@cognia/agent-config-types/host-state"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"
import type { ProjectRemovalMode } from "@/lib/db/project-scope"
import { useSyncExternalStore } from "react"
import type { WorkspaceCapabilityOverlay } from "@/lib/workspace/capability-overlay"
import { getRuntimeSnapshot, subscribeRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { isRemoteHostActive, subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import {
  useProjectStore,
  type CreateProjectOptions,
  type ProjectEdit,
  type ProjectRemovalSummary,
  type ProjectUpdates,
} from "@/stores/project/project-store"
import { normalizeRoots } from "./roots"
import type { RemovalConfirmation } from "./workspace-removal"

/**
 * True when this device is acting as a paired client whose `projects` table is
 * a Host-synced mirror rather than the local authoritative store.
 * Uses the same authority rule as `memoryWriteAuthority`: either a desktop
 * driving a selected remote Host or a companion shell paired to a Host.
 */
export function isPairedWorkspaceClient(): boolean {
  return isRemoteHostActive() || getRuntimeSnapshot().target?.kind === "companion"
}

/** Subscribe to changes that can flip {@link isPairedWorkspaceClient}. */
export function subscribePairedWorkspaceClient(listener: () => void): () => void {
  const offSnapshot = subscribeRuntimeSnapshot(listener)
  const offRemote = subscribeActiveRemoteTransport(listener)
  return () => {
    offSnapshot()
    offRemote()
  }
}

/** Reactive wrapper around {@link isPairedWorkspaceClient} for React components. */
export function useIsPairedWorkspaceClient(): boolean {
  return useSyncExternalStore(subscribePairedWorkspaceClient, isPairedWorkspaceClient, () => false)
}

export type WorkspaceHostManagedOperation =
  "create" | "capabilityOverlay" | "update" | "archive" | "remove"

/** Raised when a paired client attempts a workspace write only the Host owns. */
export class WorkspaceHostManagedWriteError extends Error {
  readonly operation: WorkspaceHostManagedOperation
  constructor(operation: WorkspaceHostManagedOperation) {
    super(`Workspace ${operation} is managed on the Host`)
    this.name = "WorkspaceHostManagedWriteError"
    this.operation = operation
  }
}

export type ProjectWriteOutcome =
  | { kind: "written"; project: Project }
  /** Queued for the Host; the change shows here once table sync brings it back. */
  | { kind: "sent-to-host" }

export type ProjectRemovalOutcome =
  { kind: "removed"; summary: ProjectRemovalSummary | undefined } | { kind: "sent-to-host" }

const SENDABLE_KEYS = new Set<string>([
  "name",
  "description",
  "customInstructions",
  "tags",
  "defaultCharacterId",
  "roots",
])

function has(updates: ProjectUpdates, key: keyof ProjectUpdates): boolean {
  return Object.prototype.hasOwnProperty.call(updates, key)
}

function optionalText(value: string | undefined): string | undefined {
  return value?.trim() || undefined
}

function tagList(tags: readonly string[] | undefined): string[] {
  return [...new Set((tags ?? []).map((tag) => tag.trim()).filter(Boolean))]
}

function wireRoots(roots: readonly WorkspaceRoot[] | undefined): HostStateProjectRoot[] {
  return normalizeRoots([...(roots ?? [])]).map((root) => ({
    path: root.path,
    ...(root.label?.trim() ? { label: root.label.trim() } : {}),
    ...(root.isPrimary ? { isPrimary: true } : {}),
  }))
}

/**
 * The wire change set for `updates` against the row as it is: only the fields
 * that differ. `sendable: false` when `updates` names a field the wire does not
 * carry; `changes: null` when nothing differs.
 */
export function hostProjectChanges(
  current: Project,
  updates: ProjectUpdates
): { sendable: false } | { sendable: true; changes: HostStateProjectChanges | null } {
  if (Object.keys(updates).some((key) => !SENDABLE_KEYS.has(key))) return { sendable: false }
  const changes: HostStateProjectChanges = {}
  if (has(updates, "name") && updates.name !== undefined) {
    const name = updates.name.trim()
    if (name && name !== current.name) changes.name = name
  }
  if (has(updates, "description")) {
    const next = optionalText(updates.description)
    if (next !== optionalText(current.description)) changes.description = next ?? null
  }
  if (has(updates, "customInstructions")) {
    const next = optionalText(updates.customInstructions)
    if (next !== optionalText(current.customInstructions)) changes.customInstructions = next ?? null
  }
  if (has(updates, "tags")) {
    const next = tagList(updates.tags)
    if (JSON.stringify(next) !== JSON.stringify(tagList(current.tags))) {
      changes.tags = next.length > 0 ? next : null
    }
  }
  if (has(updates, "defaultCharacterId")) {
    const next = updates.defaultCharacterId || undefined
    if (next !== (current.defaultCharacterId || undefined))
      changes.defaultCharacterId = next ?? null
  }
  if (has(updates, "roots")) {
    const next = wireRoots(updates.roots)
    if (JSON.stringify(next) !== JSON.stringify(wireRoots(current.roots))) changes.roots = next
  }
  return { sendable: true, changes: Object.keys(changes).length > 0 ? changes : null }
}

/** Queue `action` for the Host this device is paired to; `false` when there is none. */
async function sendToHost(action: AllowedHostStateIntent): Promise<boolean> {
  const { enqueueHostStateIntentIfAvailable } = await import("@/lib/db/mobile-outbound-queue")
  return (await enqueueHostStateIntentIfAvailable({ action })) !== null
}

function currentProject(id: string): Project {
  const project = useProjectStore.getState().projects.find((row) => row.id === id)
  if (!project) throw new Error(`Workspace ${id} not found`)
  return project
}

/**
 * Save an edit of a workspace. Written here, a function is applied to the row
 * as it is stored; sent to a Host, to this device's copy of it.
 */
export async function saveWorkspaceChanges(
  id: string,
  change: ProjectEdit
): Promise<ProjectWriteOutcome> {
  const current = currentProject(id)
  const plan = hostProjectChanges(current, typeof change === "function" ? change(current) : change)
  if (plan.sendable) {
    if (!plan.changes) return { kind: "written", project: current }
    if (await sendToHost({ kind: "project.update", projectId: id, changes: plan.changes })) {
      return { kind: "sent-to-host" }
    }
  }
  // Never fall back to mutating a paired client's synced mirror locally:
  // e.g. when a desktop is driving a remote Host without companion HostState
  // negotiation or before the session-index channel snapshot confirms.
  if (isPairedWorkspaceClient()) {
    throw new WorkspaceHostManagedWriteError("update")
  }
  return {
    kind: "written",
    project: await useProjectStore.getState().updateProjectDurably(id, change),
  }
}

/** Archive or restore a workspace. */
export async function setWorkspaceArchived(
  id: string,
  archived: boolean
): Promise<ProjectWriteOutcome> {
  currentProject(id)
  if (await sendToHost({ kind: "project.archive", projectId: id, archived })) {
    return { kind: "sent-to-host" }
  }
  if (isPairedWorkspaceClient()) {
    throw new WorkspaceHostManagedWriteError("archive")
  }
  return {
    kind: "written",
    project: await useProjectStore.getState().updateProjectDurably(id, { isArchived: archived }),
  }
}

/** Remove a workspace in the mode the person picked, doing what `confirmation` showed them. */
export async function removeWorkspace(
  id: string,
  mode: ProjectRemovalMode,
  confirmation?: RemovalConfirmation
): Promise<ProjectRemovalOutcome> {
  currentProject(id)
  if (await sendToHost({ kind: "project.remove", projectId: id, mode })) {
    return { kind: "sent-to-host" }
  }
  if (isPairedWorkspaceClient()) {
    throw new WorkspaceHostManagedWriteError("remove")
  }
  const summary = await useProjectStore.getState().deleteProject(id, mode, confirmation)
  return { kind: "removed", summary }
}

/**
 * Create a new workspace on this Host. Refused on a paired client so it cannot
 * write a local-only orphan row that never reaches the Host.
 */
export async function createWorkspace(options: CreateProjectOptions): Promise<Project> {
  if (isPairedWorkspaceClient()) {
    throw new WorkspaceHostManagedWriteError("create")
  }
  return useProjectStore.getState().createProjectDurably(options)
}

/**
 * Persist a workspace's capability overlay durably on its owning Host. Refused
 * on a paired client whose `projects` rows are synced from the Host.
 */
export async function saveWorkspaceCapabilities(
  id: string,
  capabilityOverlay: WorkspaceCapabilityOverlay
): Promise<Project> {
  if (isPairedWorkspaceClient()) {
    throw new WorkspaceHostManagedWriteError("capabilityOverlay")
  }
  return useProjectStore.getState().updateProjectDurably(id, { capabilityOverlay })
}
