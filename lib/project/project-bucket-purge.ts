import { activeAccountStorageKey } from "@/lib/accounts/account-storage-registry"
import { STANDALONE_CANVAS_SESSION_ID } from "@/lib/db/files-library-types"

export interface WorkspaceArtifactSelection {
  artifactIds: ReadonlySet<string>
  sessionIds: ReadonlySet<string>
  canvasIds?: ReadonlySet<string>
}

/**
 * Whether the workspace's move or purge takes this loaded document. It follows
 * the conversation that holds it, as its row does (`lib/db/project-scope.ts`);
 * the workspace label decides only for one that no conversation holds.
 */
function ownsDocument(
  document: { id: string; sessionId?: string; projectId?: string },
  projectId: string | undefined,
  selection: WorkspaceArtifactSelection | undefined,
  ids: ReadonlySet<string> | undefined
): boolean {
  if (!selection) return document.projectId === projectId
  const { sessionId } = document
  const held = Boolean(sessionId) && sessionId !== STANDALONE_CANVAS_SESSION_ID
  return (
    ids?.has(document.id) === true ||
    (held && selection.sessionIds.has(sessionId!)) ||
    (!held && projectId !== undefined && document.projectId === projectId)
  )
}

export function workspaceOwnsArtifact(
  artifact: { id: string; sessionId: string; projectId?: string },
  projectId: string | undefined,
  selection?: WorkspaceArtifactSelection
): boolean {
  return ownsDocument(artifact, projectId, selection, selection?.artifactIds)
}

export function workspaceOwnsCanvas(
  canvas: { id: string; sessionId?: string; projectId?: string },
  projectId: string | undefined,
  selection?: WorkspaceArtifactSelection
): boolean {
  return ownsDocument(canvas, projectId, selection, selection?.canvasIds)
}

export {
  loadedArtifactSources,
  loadedCanvasSources,
  registerArtifactSources,
} from "@/lib/db/document-sources"

type ProjectBucketPurger = (projectId: string, selection?: WorkspaceArtifactSelection) => void
type Transfer = (selection: WorkspaceArtifactSelection, target: string, detached?: string) => void
const transfers = new Map<string, Transfer>()

export function registerArtifactTransfer(id: string, transfer: Transfer): void {
  transfers.set(id, transfer)
}

export function transferProjectArtifacts(
  selection: WorkspaceArtifactSelection,
  target: string,
  detached?: string
): void {
  for (const transfer of transfers.values()) transfer(selection, target, detached)
}

const ARTIFACT_STORAGE_PREFIX = "cognia-artifacts"
const AGENT_TEAM_STORAGE_PREFIX = "cognia-agent-teams"
const registeredPurgers = new Map<string, ProjectBucketPurger>()

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function filterRecord(value: unknown, keep: (row: JsonRecord, id: string) => boolean): JsonRecord {
  if (!isRecord(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(([id, row]) => isRecord(row) && keep(row, id))
  )
}

function purgeArtifactState(
  state: JsonRecord,
  projectId: string,
  selection?: WorkspaceArtifactSelection
): void {
  const removed = new Set(selection?.artifactIds)
  for (const id of selection?.canvasIds ?? []) removed.add(id)
  const drop = (row: JsonRecord, id: string) => {
    if (row.projectId !== projectId && !removed.has(id)) return true
    removed.add(id)
    return false
  }
  if (isRecord(state.artifacts)) state.artifacts = filterRecord(state.artifacts, drop)
  if (isRecord(state.canvasDocuments)) {
    state.canvasDocuments = filterRecord(state.canvasDocuments, drop)
  }
  if (isRecord(state.pendingReviews)) {
    state.pendingReviews = filterRecord(state.pendingReviews, (_, id) => !removed.has(id))
  }

  const keep = (id: unknown): id is string => typeof id === "string" && !removed.has(id)
  const open = state.openArtifactIdsBySession
  if (isRecord(open)) {
    for (const [sessionId, ids] of Object.entries(open)) {
      if (!Array.isArray(ids)) continue
      const kept = ids.filter(keep)
      if (!kept.length || selection?.sessionIds.has(sessionId)) delete open[sessionId]
      else open[sessionId] = kept
    }
  }
  const active = state.activeArtifactIdBySession
  if (isRecord(active)) {
    for (const [sessionId, id] of Object.entries(active)) {
      if (!keep(id) || selection?.sessionIds.has(sessionId)) delete active[sessionId]
    }
  }
  const workspace = state.artifactWorkspace
  if (isRecord(workspace)) {
    if (Array.isArray(workspace.recentArtifactIds)) {
      workspace.recentArtifactIds = workspace.recentArtifactIds.filter(keep)
    }
    const context = workspace.returnContext
    if (
      isRecord(context) &&
      typeof context.activeArtifactId === "string" &&
      !keep(context.activeArtifactId)
    ) {
      workspace.returnContext = null
    }
  }
  if (typeof state.activeCanvasId === "string" && removed.has(state.activeCanvasId))
    state.activeCanvasId = null
}

function purgeAgentTeamState(state: JsonRecord, projectId: string): void {
  const removedTeamIds = new Set<string>()
  const teams = filterRecord(state.teams, (row, id) => {
    if (row.projectId !== projectId) return true
    removedTeamIds.add(id)
    return false
  })
  state.teams = teams
  state.teammates = filterRecord(
    state.teammates,
    (row) => typeof row.teamId !== "string" || !removedTeamIds.has(row.teamId)
  )
  state.tasks = filterRecord(
    state.tasks,
    (row) => typeof row.teamId !== "string" || !removedTeamIds.has(row.teamId)
  )
  if (typeof state.activeTeamId === "string" && removedTeamIds.has(state.activeTeamId)) {
    state.activeTeamId = null
  }
}

function purgePersistedSnapshot(
  storage: Storage,
  key: string,
  projectId: string,
  purge: (state: JsonRecord, projectId: string) => void
): void {
  const snapshot = storage.getItem(key)
  if (!snapshot) return
  try {
    const parsed: unknown = JSON.parse(snapshot)
    if (!isRecord(parsed) || !isRecord(parsed.state)) return
    purge(parsed.state, projectId)
    storage.setItem(key, JSON.stringify(parsed))
  } catch {
    // A malformed persisted snapshot is left untouched for the owning store's
    // migration/recovery path; project deletion must remain best-effort.
  }
}

export function registerProjectBucketPurger(id: string, purge: ProjectBucketPurger): void {
  registeredPurgers.set(id, purge)
}

export function purgeProjectBuckets(
  projectId: string,
  storage: Storage | undefined = typeof window === "undefined" ? undefined : window.localStorage,
  selection?: WorkspaceArtifactSelection
): void {
  for (const purge of registeredPurgers.values()) {
    try {
      if (selection) purge(projectId, selection)
      else purge(projectId)
    } catch {
      // One optional store must not prevent the remaining buckets from purging.
    }
  }
  if (!storage) return

  const artifacts = activeAccountStorageKey(ARTIFACT_STORAGE_PREFIX)
  const teams = activeAccountStorageKey(AGENT_TEAM_STORAGE_PREFIX)
  if (artifacts) {
    purgePersistedSnapshot(storage, artifacts, projectId, (state, id) =>
      purgeArtifactState(state, id, selection)
    )
  }
  if (teams) purgePersistedSnapshot(storage, teams, projectId, purgeAgentTeamState)
}
