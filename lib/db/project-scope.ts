// Central scope helper for the Workspace (Project) isolation model — the single
// chokepoint every scoped Dexie read/write routes through. Concentrating "resolve
// the active projectId + filter by it" here (rather than scattering
// `getActiveProject()` across call sites) is what lets a future Profile layer
// wrap isolation one level out (DB-name prefix / keyring namespace) with zero
// changes to the per-table accessors. See `docs/.../adr` Subsystem Map.

import Dexie, { type Collection, type Table } from "dexie"
import type { AppSettings, ChatSession } from "@cognia/agent-config-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { captureDatabaseScope, getDb } from "./schema"
import { captureProjectRemovalScope } from "./projects"
import { libraryItemKey } from "./files-library-types"
import { resolveProjectLibraryItemOrigins } from "./files-library-items"
import { tombstoneAgentTurnOperations } from "./shared-run-journal"
import { getSettings, saveSettings } from "./settings"
import { buildDefaultProject, DEFAULT_PROJECT_ID } from "./project-defaults"
import { purgeProjectBuckets, transferProjectArtifacts } from "@/lib/project/project-bucket-purge"
import { loggers } from "@cognia/logging"
import {
  collectUnreferencedMessageMedia,
  sweepUnreferencedMessageMedia,
} from "./message-media-refs"
import { managedGatewayLinksOf } from "@/lib/ai/agent/external/session/session-models"
import { stampOrganizationalWrite } from "./session-row-stamps"
import { removeMessageProjections, searchProjectionStores } from "./chat-search-text"
import { recordTombstones } from "./tombstones"
import {
  deleteRetrievalCorpus,
  renameRetrievalCorpus,
  retrievalCorpusTables,
} from "./retrieval-control"

export { DEFAULT_PROJECT_ID } from "./project-defaults"

/**
 * Ensure a usable workspace exists and return it. Called when no active project
 * is set: adopts the Default workspace (creating + activating it on first run).
 * Idempotent — a second call returns the same row without re-creating it.
 */
export async function ensureDefaultProject(scope?: {
  db: ReturnType<typeof getDb>
  assertActive(): void
}): Promise<Project> {
  const owner = scope ?? captureDatabaseScope()
  owner.assertActive()
  const db = scope?.db ?? getDb()
  const existing = await db.projects.get(DEFAULT_PROJECT_ID)
  owner.assertActive()
  if (existing) {
    const active = (await getSettings(scope)).activeProjectId
    owner.assertActive()
    if (!active)
      await saveSettings(
        { activeProjectId: existing.id },
        scope ? { scope, mirrorToHost: false } : undefined
      )
    owner.assertActive()
    return existing
  }
  const def = buildDefaultProject()
  await db.projects.put(def)
  owner.assertActive()
  await saveSettings(
    { activeProjectId: def.id },
    scope ? { scope, mirrorToHost: false } : undefined
  )
  owner.assertActive()
  return def
}

/**
 * Resolve the workspace id to scope a read/write to. **Never returns null** —
 * this is the invariant the whole isolation model leans on. Precedence:
 * explicit arg → persisted `AppSettings.activeProjectId` → auto-created Default.
 *
 * Pass an explicit id from contexts that already know the target project (e.g.
 * a connector inbound that resolves the conversation's owning workspace) so the
 * write isn't mis-attributed to whatever happens to be active in the UI.
 */
export async function resolveScopeProjectId(
  explicit?: string | null,
  scope?: { db: ReturnType<typeof getDb>; assertActive(): void },
  snapshot?: Pick<AppSettings, "activeProjectId">
): Promise<string> {
  scope?.assertActive()
  if (explicit) return explicit
  const owner = scope ?? captureDatabaseScope()
  const active = (snapshot ?? (await getSettings(scope))).activeProjectId
  owner.assertActive()
  if (active) return active
  return (await ensureDefaultProject(scope)).id
}

/**
 * The workspace for a row nobody at the screen is making, whose author named
 * none: the Default one, else the oldest. {@link resolveScopeProjectId} would
 * answer the workspace open right now, so the same background work would file
 * itself somewhere else each time the user switches.
 */
export async function resolveBackgroundProjectId(): Promise<string> {
  const db = getDb()
  if (await db.projects.get(DEFAULT_PROJECT_ID)) return DEFAULT_PROJECT_ID
  const oldest = (await db.projects.toArray()).sort((a, b) => +a.createdAt - +b.createdAt)[0]
  return oldest?.id ?? (await ensureDefaultProject()).id
}

/**
 * Resolve the workspace a session-child row belongs to: explicit arg →
 * the session's own `projectId` → active project → Default. Used by goal /
 * plan / loop / trace writers so a child row always inherits its session's
 * workspace, never a stale UI-active one.
 */
export async function resolveSessionProjectId(
  sessionId: string,
  explicit?: string | null
): Promise<string> {
  if (explicit) return explicit
  const session = await getDb().sessions.get(sessionId)
  return resolveScopeProjectId(session?.projectId ?? null)
}

/**
 * Filter a table to one workspace. Thin wrapper so call sites read as
 * `scopedWhere(db.sessions, pid)` instead of repeating the index string — and
 * so the Profile layer can later intercept here.
 */
export function scopedWhere<T, K>(table: Table<T, K>, projectId: string): Collection<T, K> {
  return table.where("projectId").equals(projectId)
}

/**
 * Standalone tables deleted directly by their `projectId` column. (Event/child
 * tables are dropped by parent id instead — see `CHILD_TABLES` — so an event
 * append never has to pay a parent lookup just to stamp `projectId`.)
 */
const PROJECT_SCOPED_TABLES = [
  "sessions",
  "messages",
  "chatGoals",
  "agentPlans",
  "loops",
  "canvasDocuments",
  "artifacts",
  "workflowRuns",
  "outboundQueue",
  "connectorDrafts",
  "connectorAudit",
  "conversationOverrides",
  // v100 — project-scoped RAG chunks (workspace knowledge base). Dropping the
  // local rows here handles the Dexie side; the remote vector collection is
  // dropped separately in `deleteProjectCascade` (best-effort, see below).
  "projectChunks",
  // v145 — durable AgentTeam runtime and immutable local environment profiles.
  "agentTeamRuns",
  "projectEnvironments",
  "projectEnvironmentRuns",
  "projectEnvironmentVersions",
  // v214 — a template INSTANCE records that a template was used in this
  // workspace, so it goes when the workspace does. Definitions stay: they are
  // portable library entries, confined by `TemplateDefinitionRow.workspaceId`
  // rather than owned, and deleting a workspace must not delete the library.
  "templateInstances",
  // v215 — Squad DEFINITIONS. A live squad belongs to the workspace it was
  // created in (its runs already cascaded); reusable squad templates stay
  // profile-shared and are not here.
  "agentTeams",
] as const

/** Child/event tables dropped by parent id (parent collected via its projectId). */
const CHILD_TABLES: Array<{ table: string; parentTable: string; fk: string }> = [
  { table: "chatGoalEvents", parentTable: "chatGoals", fk: "goalId" },
  { table: "agentPlanEvents", parentTable: "agentPlans", fk: "planId" },
  { table: "loopEvents", parentTable: "loops", fk: "loopId" },
  { table: "artifactVersions", parentTable: "artifacts", fk: "artifactId" },
  // ADR-0261: a source's publications go with it.
  { table: "artifactPublications", parentTable: "artifacts", fk: "artifactId" },
  { table: "canvasVersions", parentTable: "canvasDocuments", fk: "documentId" },
  { table: "canvasComments", parentTable: "canvasDocuments", fk: "documentId" },
  { table: "canvasSessions", parentTable: "canvasDocuments", fk: "documentId" },
  { table: "workflowRunEvents", parentTable: "workflowRuns", fk: "runId" },
  { table: "agentTeamChildRuns", parentTable: "agentTeamRuns", fk: "runId" },
  { table: "agentTeamTrajectory", parentTable: "agentTeamRuns", fk: "runId" },
  { table: "agentTeamCheckpoints", parentTable: "agentTeamRuns", fk: "runId" },
  { table: "agentTeamDecisions", parentTable: "agentTeamRuns", fk: "runId" },
  { table: "agentTeamSteeringReceipts", parentTable: "agentTeamRuns", fk: "runId" },
  { table: "agentTeamEvidence", parentTable: "agentTeamRuns", fk: "runId" },
  { table: "agentTeamDeliveryGraphs", parentTable: "agentTeamRuns", fk: "runId" },
  { table: "agentTeamDeliveryNodes", parentTable: "agentTeamRuns", fk: "runId" },
  { table: "agentTeamRetrospectives", parentTable: "agentTeamRuns", fk: "runId" },
  { table: "agentTeammates", parentTable: "agentTeams", fk: "teamId" },
  { table: "agentTeamTasks", parentTable: "agentTeams", fk: "teamId" },
]

/**
 * Scoped tables whose rows belong to a CONVERSATION: beside the denormalized
 * `projectId` they carry an indexed `sessionId`, and the session's own
 * `projectId` is the authority on where they live. A conversation moved to
 * another workspace keeps its rows; deleting the workspace it left must not
 * take them. Rows written before moves re-stamped them still carry the
 * old label, so every cascade decides by the session, not the label.
 */
const SESSION_OWNED_TABLES = [
  "messages",
  "chatGoals",
  "agentPlans",
  "loops",
  "artifacts",
  "canvasDocuments",
  "connectorDrafts",
  "conversationOverrides",
] as const satisfies readonly (typeof PROJECT_SCOPED_TABLES)[number][]

type SessionOwnedTable = (typeof SESSION_OWNED_TABLES)[number]

const SESSION_OWNED_SET: ReadonlySet<string> = new Set(SESSION_OWNED_TABLES)

/**
 * Scoped tables a paired device pulls by an `updatedAt` cursor
 * (`lib/sync/desktop-sync-source.ts`). A row whose `projectId` changes must
 * move that cursor or a device that already holds it never learns the new
 * owner. `sessions` is stamped separately so it keeps its place in the
 * recency order (`stampOrganizationalWrite`).
 */
const SYNCED_BY_UPDATED_AT: ReadonlySet<string> = new Set([
  "chatGoals",
  "agentPlans",
  "connectorDrafts",
  "outboundQueue",
  "conversationOverrides",
  "templateInstances",
  "agentTeams",
  "projectEnvironments",
])

/**
 * Refuse to move or delete a workspace's conversations while one is frozen for
 * a cross-host handoff: the row belongs to the handoff until it ends. The same
 * rule as the session write guard's (`lib/chat/session-write-guard.ts`), kept
 * here because `lib/db` does not import the chat module.
 */
function assertNoHandoffLock(
  sessions: ReadonlyArray<{ id: string; handoffLock?: { ticketId: string } }>
): void {
  const locked = sessions.find((session) => session.handoffLock)
  if (locked) {
    throw new Error(
      `Session ${locked.id} is read-only while handoff ${locked.handoffLock!.ticketId} runs; retry once it ends`
    )
  }
}

/** Re-label one row as `projectId`, moving its sync cursor when it has one. */
function relabelRow(table: string, row: Record<string, unknown>, projectId: string, now: number) {
  row.projectId = projectId
  if (SYNCED_BY_UPDATED_AT.has(table) && typeof row.updatedAt === "number") {
    row.updatedAt = Math.max(now, row.updatedAt + 1)
  }
}

/** The rows hanging off a document (artifact or canvas) that carry its workspace too. */
function documentChildTables(db: ReturnType<typeof getDb>) {
  return [
    db.artifactVersions,
    db.canvasVersions,
    db.canvasComments,
    db.canvasSessions,
    db.contextComments,
  ]
}

/** The tables a move re-stamps, for a caller opening the transaction. */
export function sessionOwnedRowTables(db: ReturnType<typeof getDb>) {
  return [
    ...SESSION_OWNED_TABLES.map((name) => db.table(name)),
    db.libraryItems,
    ...documentChildTables(db),
  ]
}

interface DocumentIds {
  artifacts: readonly string[]
  canvasDocuments: readonly string[]
}

/** `name`'s documents alone, when it is a document table. */
function documentIdsOf(name: SessionOwnedTable, ids: readonly string[]): DocumentIds | undefined {
  if (name === "artifacts") return { artifacts: ids, canvasDocuments: [] }
  if (name === "canvasDocuments") return { artifacts: [], canvasDocuments: ids }
  return undefined
}

/** The comments left on these documents, or nothing when there are none to look for. */
function documentComments(db: ReturnType<typeof getDb>, ids: DocumentIds) {
  const resources = [
    ...ids.artifacts.map((id) => ["artifact", id]),
    ...ids.canvasDocuments.map((id) => ["canvas-document", id]),
  ]
  if (resources.length === 0) return undefined
  return db.contextComments.where("[resourceKind+resourceId]").anyOf(resources)
}

/**
 * Move documents' children with them and, once the transaction commits, the
 * copies the stores hold: the canvas bridge writes the store's copy back over
 * the row, so a store left behind would undo the move.
 */
async function transferDocuments(
  db: ReturnType<typeof getDb>,
  ids: DocumentIds,
  projectId: string,
  sessionIds: readonly string[] = [],
  detached?: string,
  scope?: { isActive(): boolean }
) {
  if (ids.artifacts.length) {
    await db.artifactVersions
      .where("artifactId")
      .anyOf([...ids.artifacts])
      .modify({ projectId })
  }
  if (ids.canvasDocuments.length) {
    for (const name of ["canvasVersions", "canvasComments", "canvasSessions"] as const) {
      await db
        .table(name)
        .where("documentId")
        .anyOf([...ids.canvasDocuments])
        .modify({ projectId })
    }
  }
  await documentComments(db, ids)?.modify({ projectId })
  let root = Dexie.currentTransaction!
  while (root.parent) root = root.parent
  root.on("complete", () => {
    if ((scope && !scope.isActive()) || db !== getDb()) return
    Dexie.ignoreTransaction(() => {
      transferProjectArtifacts(
        {
          artifactIds: new Set(ids.artifacts),
          canvasIds: new Set(ids.canvasDocuments),
          sessionIds: new Set(sessionIds),
        },
        projectId,
        detached
      )
    })
  })
}

/**
 * Re-stamp a moved conversation's own rows with its new workspace, so every
 * workspace-scoped read (artifacts, goals, plans, search) follows it. Called by
 * each move (`lib/chat/session-workspace-move-writes.ts`, the Host's
 * `session.workspace` applier). Joins the caller's transaction when it holds
 * {@link sessionOwnedRowTables}. Idempotent.
 */
export async function restampSessionOwnedRows(
  sessionId: string,
  projectId: string,
  now: number = Date.now(),
  db: ReturnType<typeof getDb> = getDb()
): Promise<void> {
  await db.transaction("rw", sessionOwnedRowTables(db), async () => {
    const ids = { artifacts: [] as string[], canvasDocuments: [] as string[] }
    for (const name of SESSION_OWNED_TABLES) {
      await db
        .table(name)
        .where("sessionId")
        .equals(sessionId)
        .modify((row: Record<string, unknown>) => {
          if (name === "artifacts" || name === "canvasDocuments") ids[name].push(row.id as string)
          if (row.projectId !== projectId) relabelRow(name, row, projectId, now)
        })
    }
    await transferDocuments(db, ids, projectId, [sessionId])
    // Older Files entries can lack the origin index even though the source is still present.
    const libraryKeys = [
      ...ids.artifacts.map((id) => libraryItemKey("artifact", id)),
      ...ids.canvasDocuments.map((id) => libraryItemKey("canvas", id)),
    ]
    if (libraryKeys.length) {
      await db.libraryItems
        .where(":id")
        .anyOf(libraryKeys)
        .modify((row) => {
          if (row.originSessionId === sessionId) return false
          row.originSessionId = sessionId
        })
    }
    await db.libraryItems
      .where("originSessionId")
      .equals(sessionId)
      .modify((row) => {
        if (row.kind === "artifact" || row.projectId !== undefined) row.projectId = projectId
      })
  })
}

interface SessionOwnedPartition {
  /**
   * Rows that belong to the workspace: rows of its own conversations (whatever
   * they are labeled) and labeled rows whose conversation no longer exists.
   */
  owned: string[]
  /** Labeled rows whose conversation is not the workspace's, by where they belong. */
  elsewhere: Map<string, string[]>
}

/**
 * Split one session-owned table's rows for a workspace by the conversation
 * that holds them. Reads keys through the indexes; only rows labeled with the
 * workspace but held by a conversation outside it are read whole, which is
 * none unless a move predates re-stamping. One whose conversation names no
 * workspace belongs in Default: it is not the workspace's to delete, and its
 * label would otherwise name one that is gone. Must run inside a transaction
 * that holds the table and `sessions`.
 */
async function partitionSessionOwnedRows(
  db: ReturnType<typeof getDb>,
  name: SessionOwnedTable,
  projectId: string,
  projectSessionIds: readonly string[]
): Promise<SessionOwnedPartition> {
  const table = db.table(name)
  const ownedKeys = projectSessionIds.length
    ? ((await table
        .where("sessionId")
        .anyOf([...projectSessionIds])
        .primaryKeys()) as string[])
    : []
  const owned = new Set(ownedKeys)
  const labeled = (await table.where("projectId").equals(projectId).primaryKeys()) as string[]
  const leftover = labeled.filter((key) => !owned.has(key))
  const elsewhere = new Map<string, string[]>()
  if (leftover.length === 0) return { owned: [...owned], elsewhere }
  const rows = (await table.bulkGet(leftover)) as Array<{ sessionId?: string } | undefined>
  const holderIds = [...new Set(rows.flatMap((row) => (row?.sessionId ? [row.sessionId] : [])))]
  const holders = new Map(
    (await db.sessions.bulkGet(holderIds)).flatMap((session) =>
      session ? [[session.id, session.projectId] as const] : []
    )
  )
  rows.forEach((row, index) => {
    const key = leftover[index]!
    const holderId = row?.sessionId
    if (!holderId || !holders.has(holderId)) {
      owned.add(key)
      return
    }
    const holderProject = holders.get(holderId) ?? DEFAULT_PROJECT_ID
    if (holderProject === projectId) return
    const keys = elsewhere.get(holderProject) ?? []
    keys.push(key)
    elsewhere.set(holderProject, keys)
  })
  return { owned: [...owned], elsewhere }
}

/**
 * "Delete data" would uninstall apps nobody confirmed for this device. Refused
 * at admission, before anything is moved or deleted. A paired client cannot
 * confirm them for its Host: the list and the uninstall are the Host's.
 */
export class WorkspaceAppsUnconfirmedError extends Error {
  readonly code = "workspace_apps_unconfirmed"

  constructor(
    readonly projectId: string,
    readonly installIds: readonly string[]
  ) {
    super(`Workspace ${projectId} has installed apps that were not confirmed for removal`)
    this.name = "WorkspaceAppsUnconfirmedError"
  }
}

function assertAppsConfirmed(
  projectId: string,
  installs: readonly { installId: string }[],
  confirmedInstallIds: readonly string[]
): void {
  const confirmed = new Set(confirmedInstallIds)
  const missing = installs.filter((install) => !confirmed.has(install.installId))
  if (missing.length > 0) {
    throw new WorkspaceAppsUnconfirmedError(
      projectId,
      missing.map((install) => install.installId)
    )
  }
}

/** The removal's admission: throws unless every app "delete data" uninstalls was confirmed. */
export async function assertWorkspaceAppsConfirmed(
  projectId: string,
  sessionIds: readonly string[],
  confirmedInstallIds: readonly string[]
): Promise<void> {
  assertAppsConfirmed(
    projectId,
    await workspaceAppInstalls(projectId, sessionIds),
    confirmedInstallIds
  )
}

/** Preview and commit use the cascade's exact ownership, including moved conversations. */
export async function workspaceAppInstalls(
  projectId: string,
  sessionIds: readonly string[],
  db = getDb()
) {
  if (!(await db.artifactAppInstalls.count())) return []
  const { owned } = await partitionSessionOwnedRows(db, "artifacts", projectId, sessionIds)
  return owned.length ? db.artifactAppInstalls.where("artifactId").anyOf(owned).toArray() : []
}

/** What a workspace holds, decided by the same ownership rules its removal uses. */
export interface WorkspaceContentCounts {
  conversations: number
  canvases: number
  artifacts: number
  knowledgeFiles: number
  issues: number
}

export async function countWorkspaceContents(
  projectId: string,
  sessionIds: readonly string[],
  db = getDb()
): Promise<WorkspaceContentCounts> {
  const [canvases, artifacts, project, issues] = await Promise.all([
    partitionSessionOwnedRows(db, "canvasDocuments", projectId, sessionIds),
    partitionSessionOwnedRows(db, "artifacts", projectId, sessionIds),
    db.projects.get(projectId),
    db.issues.where("projectId").equals(projectId).count(),
  ])
  return {
    conversations: sessionIds.length,
    canvases: canvases.owned.length,
    artifacts: artifacts.owned.length,
    knowledgeFiles: project?.knowledgeBase?.length ?? 0,
    issues,
  }
}

async function relabelPartitionElsewhere(
  db: ReturnType<typeof getDb>,
  name: SessionOwnedTable,
  elsewhere: ReadonlyMap<string, readonly string[]>,
  now: number,
  scope: ReturnType<typeof captureProjectRemovalScope>
): Promise<void> {
  for (const [owner, keys] of elsewhere) {
    await db
      .table(name)
      .where(":id")
      .anyOf([...keys])
      .modify((row: Record<string, unknown>) => relabelRow(name, row, owner, now))
    const documents = documentIdsOf(name, keys)
    if (documents) await transferDocuments(db, documents, owner, [], undefined, scope)
  }
}

/**
 * Session-child tables keyed by `sessionId` (no own `projectId` column). When a
 * workspace is deleted we drop these by the project's session ids so no orphan
 * usage/draft/state rows survive.
 */
const SESSION_CHILD_TABLES = [
  "sessionUsage",
  "chatDrafts",
  "chatInputHistory",
  "sessionState",
  "messageMediaRefs",
  "chatTurnSummaries",
  "chatTranscriptIndexState",
  // Staged remote attachments for a session that is going away. The bytes are
  // the whole point of the row, so leaving them behind would keep a deleted
  // workspace's files on disk with nothing left that can reference them.
  "sessionAttachmentUploads",
  // agentTraces carries `sessionId` — cascade by session so the high-volume
  // trace flush never pays a per-span lookup just to stamp `projectId`.
  "agentTraces",
] as const

/**
 * How a workspace's contents are settled when the workspace is removed.
 * Removing a workspace is not the same decision as destroying what was in it.
 */
export type ProjectRemovalMode = "detach" | "delete-data"

/** `name`, or `stem (2).ext`, `stem (3).ext` … when `taken` already has it. */
function freeFileName(name: string, taken: ReadonlySet<string>): string {
  const dot = name.lastIndexOf(".")
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""]
  let candidate = name
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${stem} (${n})${ext}`
  return candidate
}

/**
 * Move a workspace's knowledge files to `landingId`. The files live on the
 * workspace's own row, and search reads only the chunks of files a workspace
 * lists, so the files and the index built from them move with the chunks. The
 * vectors stay in the collection each chunk names.
 */
async function moveKnowledgeFiles(
  db: ReturnType<typeof getDb>,
  projectId: string,
  landingId: string,
  now: number,
  corpusIdOf: (projectId: string, fileId: string) => string
): Promise<void> {
  const files = (await db.projects.get(projectId))?.knowledgeBase ?? []
  const landing = await db.projects.get(landingId)
  if (files.length === 0 || !landing) return
  const kept = landing.knowledgeBase ?? []
  const taken = new Set(kept.map((file) => file.name))
  const moved = files.map((file) => {
    const name = freeFileName(file.name, taken)
    taken.add(name)
    return { ...file, name }
  })
  await db.projects.put({
    ...landing,
    knowledgeBase: [...kept, ...moved],
    updatedAt: new Date(Math.max(now, +new Date(landing.updatedAt) + 1)),
  })
  await db.projects.update(projectId, { knowledgeBase: [] })
  for (const { id } of files) {
    await renameRetrievalCorpus(corpusIdOf(projectId, id), corpusIdOf(landingId, id), db)
  }
}

/**
 * Hand a workspace's contents to the Default workspace instead of destroying
 * them — the default answer when a workspace is removed.
 *
 * The top-level scoped tables are rewritten; child and event tables key off
 * their parent's id, so they follow without a second sweep. Conversation-owned
 * rows follow their conversation: those of the workspace's conversations go to
 * Default with them, and rows still labeled with the workspace whose
 * conversation was moved elsewhere earlier are re-labeled to where it lives.
 *
 * Sessions additionally lose an `executionContext` that names the workspace
 * being removed: leaving it would make every later send resolve against a
 * project that no longer exists — `resolveSessionWorkspace` correctly refuses
 * to substitute another one, so the turn would fail rather than run somewhere
 * wrong, but failing forever is not a resting state. Dropping it lets the next
 * send rebuild the binding the same way a fresh conversation does. Task
 * Workspace history is addressed by session id on the host and is untouched.
 * A conversation bound to a folder on an SSH machine (ADR-0082 D1.2) does not
 * run in the workspace at all, so it keeps its binding and only the owner it
 * names moves, exactly as in a single move (`planSessionMove`).
 *
 * `settle`, when given, runs inside the same transaction once everything has
 * moved, so a removal's record that the contents are settled commits with them
 * or not at all.
 *
 * Every moved row a paired device pulls by cursor is stamped so the device
 * learns the new owner, and the workspace's conversation folders move to
 * Default after its own, so a moved conversation never names a folder of a
 * workspace that is gone. A conversation frozen for a cross-host handoff
 * refuses the whole move (`SessionHandoffLockedError`).
 *
 * The issue tracker and the knowledge files with their index move as well, and
 * nothing of either is deleted.
 *
 * Returns the workspace the contents landed in, as it is afterwards.
 */
export async function detachProjectContents(
  projectId: string,
  settle?: () => Promise<void>
): Promise<Project> {
  const scope = captureProjectCleanup(projectId)
  const fallback = await ensureDefaultProject(scope)
  const { issueWorkspaceTables, moveIssueDataToWorkspace } = await import("./issue-projects")
  const { projectCorpusId } = await import("@/lib/project-knowledge/ingest/persist")
  scope.assertActive()
  if (fallback.id === projectId) {
    throw new Error("the Default workspace cannot be detached into itself")
  }
  const { db } = scope
  const now = Date.now()
  const tables = [
    ...PROJECT_SCOPED_TABLES.map((name) => db.table(name)),
    db.sessionFolders,
    db.libraryItems,
    ...documentChildTables(db),
    ...issueWorkspaceTables(db),
    ...retrievalCorpusTables(db),
    db.projects,
  ]
  return db.transaction("rw", tables, async () => {
    const projectSessions = await scopedWhere(db.sessions, projectId).toArray()
    assertNoHandoffLock(projectSessions)
    const sessionIds = projectSessions.map((session) => session.id)
    for (const name of SESSION_OWNED_TABLES) {
      const { owned, elsewhere } = await partitionSessionOwnedRows(db, name, projectId, sessionIds)
      const documents = documentIdsOf(name, owned)
      if (documents)
        await transferDocuments(db, documents, fallback.id, sessionIds, projectId, scope)
      if (owned.length > 0) {
        await db
          .table(name)
          .where(":id")
          .anyOf(owned)
          .modify((row: Record<string, unknown>) => relabelRow(name, row, fallback.id, now))
      }
      await relabelPartitionElsewhere(db, name, elsewhere, now, scope)
    }
    for (const name of PROJECT_SCOPED_TABLES) {
      if (SESSION_OWNED_SET.has(name)) continue
      if (name === "sessions") {
        await db
          .table(name)
          .where("projectId")
          .equals(projectId)
          .modify((row: Record<string, unknown>) => {
            rehomeRemovedSession(row as Partial<ChatSession>, fallback.id)
            stampOrganizationalWrite(row as { lastMessageAt?: number; updatedAt: number }, now)
          })
        continue
      }
      await db
        .table(name)
        .where("projectId")
        .equals(projectId)
        .modify((row: Record<string, unknown>) => relabelRow(name, row, fallback.id, now))
    }
    const folders = await db.sessionFolders.where("projectId").equals(projectId).toArray()
    if (folders.length > 0) {
      const landing = await db.sessionFolders.where("projectId").equals(fallback.id).toArray()
      let order = landing.reduce((max, folder) => Math.max(max, folder.order), -1)
      for (const folder of [...folders].sort((a, b) => a.order - b.order)) {
        order += 1
        await db.sessionFolders.update(folder.id, {
          projectId: fallback.id,
          order,
          updatedAt: now,
        })
      }
    }
    await relabelLibraryItemsForRemovedProject(db, projectId, fallback.id, sessionIds)
    await moveIssueDataToWorkspace(projectId, fallback.id, now, db)
    await moveKnowledgeFiles(db, projectId, fallback.id, now, projectCorpusId)
    scope.assertActive()
    await settle?.()
    scope.assertActive()
    return (await db.projects.get(fallback.id)) ?? fallback
  })
}

/**
 * Put a conversation of a removed workspace into `landingId`: its binding goes
 * unless it runs in a folder on an SSH machine. Shared by the removal and by a
 * conversation created for the workspace after its contents had moved.
 */
export function rehomeRemovedSession(row: Partial<ChatSession>, landingId: string): void {
  row.projectId = landingId
  const context = row.executionContext
  if (context?.workspaceBinding?.kind === "ssh") {
    row.executionContext = { ...context, projectId: landingId }
  } else {
    delete row.executionContext
  }
}

/**
 * Kept files and uploads (ADR-0200) of a workspace whose contents move to
 * `landingId`. An item follows its origin conversation, like every other
 * conversation-owned row: one of the workspace's own goes with it, whatever it
 * was stamped with, and one whose conversation lives elsewhere follows that
 * conversation. An item with no conversation, or whose conversation is gone,
 * lands with the workspace's other contents.
 */
async function relabelLibraryItemsForRemovedProject(
  db: ReturnType<typeof getDb>,
  projectId: string,
  landingId: string,
  sessionIds: readonly string[]
): Promise<void> {
  if (sessionIds.length > 0) {
    await db.libraryItems
      .where("originSessionId")
      .anyOf([...sessionIds])
      .modify((row) => {
        if (row.kind === "artifact" || row.projectId !== undefined) row.projectId = landingId
      })
  }
  const labeled = await resolveProjectLibraryItemOrigins(db, projectId)
  const originIds = [...new Set(labeled.flatMap((row) => row.originSessionId ?? []))]
  const holders = new Map(
    (await db.sessions.bulkGet(originIds)).flatMap((session) =>
      session?.projectId ? [[session.id, session.projectId] as const] : []
    )
  )
  for (const row of labeled) {
    const owner = (row.originSessionId && holders.get(row.originSessionId)) || landingId
    await db.libraryItems.update(row.key, { projectId: owner })
  }
}

/**
 * Cleanup a committed "delete data" cascade does after its transaction, and
 * may not finish: unreferenced media bytes, orphaned Squad content objects and
 * the remote vector collection. None of it is reachable from a workspace any
 * more. A failed step or a change of account leaves work for {@link retryProjectCleanup}.
 */
export type ProjectCleanupStep = "media" | "runtime-objects" | "vectors"

export interface ProjectCascadeResult {
  /** Steps still owed in plan order, including any skipped after a change of account. */
  residue: ProjectCleanupStep[]
}

function captureProjectCleanup(projectId: string) {
  return { ...captureProjectRemovalScope(projectId), db: getDb() }
}

export async function deleteProjectCascade(
  projectId: string,
  confirmedInstallIds: readonly string[] = [],
  /** Uninstalls one app. Called for each in turn, so each can be recorded as it goes. */
  uninstallForDeletion?: (install: { installId: string; displayName: string }) => Promise<void>,
  /**
   * Runs inside the cascade's transaction, last: the removal's record that the
   * contents are gone commits with the deletion. The cleanup steps have not run
   * yet, so it is handed all of them as still owed.
   */
  settle?: (owed: ProjectCleanupStep[]) => Promise<void>
): Promise<ProjectCascadeResult> {
  const scope = captureProjectCleanup(projectId)
  const { db } = scope
  const cleanup: ProjectCleanupStep[] = ["media", "runtime-objects", "vectors"]
  const { deleteOutboundJobs, outboundDeletionTables } = await import("./outbound-jobs")
  const { agentTeamRunContentHashes, purgeManagedChildSessions } =
    await import("./agent-team-runtime")
  const { projectCorpusId } = await import("@/lib/project-knowledge/ingest/persist")
  const { deleteLibraryItemsForProjectInTransaction, libraryProjectCascadeTables } =
    await import("./files-library-items")
  scope.assertActive()
  // Native histories live outside Dexie. Remove them before the transaction
  // drops their durable links; a host failure leaves the workspace retryable.
  const sessionsBeforeCleanup = await scopedWhere(db.sessions, projectId).toArray()
  assertNoHandoffLock(sessionsBeforeCleanup)
  const installs = await workspaceAppInstalls(
    projectId,
    sessionsBeforeCleanup.map((s) => s.id),
    db
  )
  if (installs.length) {
    assertAppsConfirmed(projectId, installs, confirmedInstallIds)
    if (!uninstallForDeletion)
      throw new Error("Installed apps cannot be uninstalled on this device.")
    for (const install of installs) {
      scope.assertActive()
      await uninstallForDeletion(install)
    }
  }
  const runIds = (await db.agentTeamRuns
    .where("projectId")
    .equals(projectId)
    .primaryKeys()) as string[]
  const childrenBeforeCleanup = runIds.length
    ? await db.agentTeamChildRuns.where("runId").anyOf(runIds).toArray()
    : []
  // Every gateway task a row still names: its current link and the retained
  // ones a model switch kept for resume.
  const managedSessionLinks = sessionsBeforeCleanup.flatMap((row) =>
    managedGatewayLinksOf(row.engineSession)
  )
  if (managedSessionLinks.length > 0) {
    const { cleanupManagedExternalAgentSessions } = await import("./sessions")
    await cleanupManagedExternalAgentSessions(sessionsBeforeCleanup, scope)
  }
  if (childrenBeforeCleanup.some((row) => row.sessionId?.startsWith("cognia-gateway:"))) {
    await purgeManagedChildSessions(childrenBeforeCleanup, scope)
  }
  const cleanedSessionLinks = new Set(managedSessionLinks.map((link) => link.nativeId))
  const cleanedChildLinks = new Set(childrenBeforeCleanup.map((row) => row.sessionId))

  const tableNames = new Set<string>([
    ...PROJECT_SCOPED_TABLES,
    ...CHILD_TABLES.map((c) => c.table),
    ...SESSION_CHILD_TABLES,
  ])
  const tables = [
    ...[...tableNames, "connectorInboundJobs", "syncTombstones", "sharedRunJournals"].map((t) =>
      db.table(t)
    ),
    ...outboundDeletionTables(db),
    ...libraryProjectCascadeTables(db),
    db.artifactAppInstalls,
    db.contextComments,
    db.sessionFolders,
    ...searchProjectionStores(db),
    ...retrievalCorpusTables(db),
    db.projects,
  ]
  const orphanCandidates = new Set<string>()
  const contentCandidates = new Set<string>()

  const removed = await db.transaction("rw", tables, async () => {
    const now = Date.now()
    const projectSessions = await scopedWhere(db.sessions, projectId).toArray()
    if (
      projectSessions.some((row) =>
        managedGatewayLinksOf(row.engineSession).some(
          (link) => !cleanedSessionLinks.has(link.nativeId)
        )
      )
    ) {
      throw new Error("Workspace sessions changed during native cleanup; retry deletion")
    }
    // A conversation frozen for a cross-host handoff is not this device's to
    // delete, the same refusal its own delete makes.
    assertNoHandoffLock(projectSessions)
    const currentRuns = (await db.agentTeamRuns
      .where("projectId")
      .equals(projectId)
      .primaryKeys()) as string[]
    const currentChildren = currentRuns.length
      ? await db.agentTeamChildRuns.where("runId").anyOf(currentRuns).toArray()
      : []
    if (
      currentChildren.some(
        (row) =>
          row.sessionId?.startsWith("cognia-gateway:") && !cleanedChildLinks.has(row.sessionId)
      )
    ) {
      throw new Error("Workspace tasks changed during native cleanup; retry deletion")
    }
    const sessionIds = projectSessions.map((session) => session.id)
    // Operation completions copy reply text; keep only content-free tombstones
    // so a retried operation ends as a cancellation, never a replay.
    await tombstoneAgentTurnOperations(new Set(sessionIds), db)

    // Decide conversation-owned rows by the conversation that holds them
    // before anything is deleted: a conversation moved out keeps its history.
    const partitions = new Map<SessionOwnedTable, SessionOwnedPartition>()
    for (const name of SESSION_OWNED_TABLES) {
      partitions.set(name, await partitionSessionOwnedRows(db, name, projectId, sessionIds))
    }
    const ownedOf = (name: SessionOwnedTable) => partitions.get(name)!.owned

    // The source and its publications can only be removed after every install
    // is gone, including an install that appeared after the preview.
    const artifactIds = ownedOf("artifacts")
    if (
      artifactIds.length &&
      (await db.artifactAppInstalls.where("artifactId").anyOf(artifactIds).first())
    ) {
      throw new Error("An installed app still uses this workspace.")
    }
    const overrideConversationKeys = ownedOf("conversationOverrides")
    const inboundConversationKeys = Array.from(
      new Set([
        ...overrideConversationKeys,
        ...projectSessions.flatMap((session) =>
          session.platformBinding?.conversationKey ? [session.platformBinding.conversationKey] : []
        ),
      ])
    )

    // Collect parent ids for the project so child/event tables can be dropped by
    // foreign key (covers child rows that never had a `projectId` stamped).
    const parentIds = new Map<string, string[]>()
    for (const { parentTable } of CHILD_TABLES) {
      if (parentIds.has(parentTable)) continue
      parentIds.set(
        parentTable,
        SESSION_OWNED_SET.has(parentTable)
          ? ownedOf(parentTable as SessionOwnedTable)
          : ((await db
              .table(parentTable)
              .where("projectId")
              .equals(projectId)
              .primaryKeys()) as string[])
      )
    }
    const deletedMessageIds = ownedOf("messages")
    // Synced tables whose own deletes tombstone (`lib/db/goals.ts`,
    // `lib/db/plans.ts`, `lib/db/workflows.ts`); a workspace delete must too, or
    // a paired phone keeps the workspace's goals, plans and runs forever. A
    // goal tombstone also takes the goal's synced events with it on the phone.
    const deletedGoalIds = ownedOf("chatGoals")
    const deletedPlanIds = ownedOf("agentPlans")
    const deletedRunIds = (await db.workflowRuns
      .where("projectId")
      .equals(projectId)
      .primaryKeys()) as string[]
    // The workspace's folders go too, as a folder delete does, each with a
    // tombstone for a paired device.
    const deletedFolderIds = (await db.sessionFolders
      .where("projectId")
      .equals(projectId)
      .primaryKeys()) as string[]
    const deletedEnvironmentIds = (await db.projectEnvironments
      .where("projectId")
      .equals(projectId)
      .primaryKeys()) as string[]
    // Deletion evidence comes first, on this captured database: its stamps have
    // to pass the rows', and the cascade fails if it cannot be committed.
    for (const [table, ids] of [
      ["sessions", sessionIds],
      ["sessionState", sessionIds],
      ["messages", deletedMessageIds],
      ["goals", deletedGoalIds],
      ["plans", deletedPlanIds],
      ["workflowRuns", deletedRunIds],
      ["sessionFolders", deletedFolderIds],
      ["projectEnvironments", deletedEnvironmentIds],
    ] as const)
      await recordTombstones(table, ids, now, undefined, db)
    if (sessionIds.length > 0) {
      const refs = await db.messageMediaRefs.where("sessionId").anyOf(sessionIds).toArray()
      for (const ref of refs) orphanCandidates.add(ref.hash)
    }
    for (const hash of await agentTeamRunContentHashes(currentRuns, db)) contentCandidates.add(hash)
    for (const { table, parentTable, fk } of CHILD_TABLES) {
      const ids = parentIds.get(parentTable) ?? []
      if (ids.length > 0) await db.table(table).where(fk).anyOf(ids).delete()
    }
    await documentComments(db, {
      artifacts: artifactIds,
      canvasDocuments: ownedOf("canvasDocuments"),
    })?.delete()
    // A comment on a file of the workspace's folders names the workspace itself.
    await db.contextComments
      .where("projectId")
      .equals(projectId)
      .and((row) => row.resourceKind === "project-file")
      .delete()
    for (const t of PROJECT_SCOPED_TABLES) {
      if (SESSION_OWNED_SET.has(t)) {
        const name = t as SessionOwnedTable
        const owned = ownedOf(name)
        if (owned.length > 0) await db.table(name).bulkDelete(owned)
        await relabelPartitionElsewhere(db, name, partitions.get(name)!.elsewhere, now, scope)
      } else if (t === "outboundQueue") {
        await deleteOutboundJobs(db.outboundQueue.where("projectId").equals(projectId))
      } else {
        await db.table(t).where("projectId").equals(projectId).delete()
      }
    }
    if (sessionIds.length > 0) {
      for (const t of SESSION_CHILD_TABLES) {
        await db.table(t).where("sessionId").anyOf(sessionIds).delete()
      }
    }
    if (inboundConversationKeys.length > 0) {
      await db.connectorInboundJobs.where("conversationKey").anyOf(inboundConversationKeys).delete()
    }
    // Files items of this workspace (ADR-0200) go with it, in this transaction:
    // its artifacts and canvas documents were just deleted, and a kept image or
    // file must not outlive the workspace the user asked to wipe. An item kept
    // from a conversation that moved out follows that conversation instead.
    const library = await deleteLibraryItemsForProjectInTransaction(db, projectId, sessionIds)
    for (const hash of library.released) orphanCandidates.add(hash)
    // A conversation still filed in one of the deleted folders (one of no
    // workspace can be) is unfiled and stamped.
    if (deletedFolderIds.length > 0) {
      await db.sessions
        .where("folderId")
        .anyOf(deletedFolderIds)
        .modify((session) => {
          delete session.folderId
          stampOrganizationalWrite(session, now)
        })
      await db.sessionFolders.bulkDelete(deletedFolderIds)
    }
    await removeMessageProjections(db, deletedMessageIds)
    // The chunks are gone, so the files go from the row and the index with them.
    const knowledge = (await db.projects.get(projectId))?.knowledgeBase ?? []
    if (knowledge.length > 0) await db.projects.update(projectId, { knowledgeBase: [] })
    for (const file of knowledge)
      await deleteRetrievalCorpus(projectCorpusId(projectId, file.id), db)
    scope.assertActive()
    await settle?.(cleanup)
    scope.assertActive()
    return {
      artifactIds: new Set(artifactIds),
      sessionIds: new Set(sessionIds),
      canvasIds: new Set(ownedOf("canvasDocuments")),
    }
  })

  if (scope.isActive()) purgeProjectBuckets(projectId, undefined, removed)
  const residue = await runProjectCleanup(projectId, cleanup, scope, {
    media: () => collectUnreferencedMessageMedia(orphanCandidates, { db }),
    runtimeObjects: () => deleteOrphanedRuntimeObjects(db, contentCandidates),
  })
  return { residue }
}

/**
 * Finish the cleanup a committed cascade left behind. Media and runtime objects
 * are swept whole: the candidates died with the transaction, and an
 * unreferenced blob is unreferenced whichever workspace it came from. Returns
 * the steps still owed.
 */
export async function retryProjectCleanup(
  projectId: string,
  steps: readonly ProjectCleanupStep[]
): Promise<ProjectCleanupStep[]> {
  const scope = captureProjectCleanup(projectId)
  return runProjectCleanup(projectId, steps, scope, {
    media: () => sweepUnreferencedMessageMedia({ db: scope.db }),
    runtimeObjects: () => deleteOrphanedRuntimeObjects(scope.db),
  })
}

async function runProjectCleanup(
  projectId: string,
  steps: readonly ProjectCleanupStep[],
  scope: ReturnType<typeof captureProjectCleanup>,
  collect: { media: () => Promise<unknown>; runtimeObjects: () => Promise<unknown> }
): Promise<ProjectCleanupStep[]> {
  const remaining: ProjectCleanupStep[] = []
  for (const step of new Set(steps)) {
    if (!scope.isActive()) {
      remaining.push(step)
      continue
    }
    try {
      if (step === "media") await collect.media()
      else if (step === "runtime-objects") await collect.runtimeObjects()
      else await purgeProjectVectorCollection(projectId, scope)
    } catch (error) {
      loggers.store.warn(`project ${step} cleanup failed`, { projectId, error: String(error) })
      remaining.push(step)
    }
  }
  return remaining
}

/**
 * Delete the runtime objects no run names any more: of `candidates`, what the
 * deleted runs named, or of every stored object when they are not known.
 */
async function deleteOrphanedRuntimeObjects(
  db: ReturnType<typeof getDb>,
  candidates?: ReadonlySet<string>
): Promise<void> {
  const { agentTeamContentTables, deleteUnreferencedAgentTeamContent } =
    await import("./agent-team-runtime")
  await db.transaction("rw", agentTeamContentTables(db), async () => {
    await deleteUnreferencedAgentTeamContent(
      candidates ?? ((await db.agentTeamContentObjects.toCollection().primaryKeys()) as string[]),
      db
    )
  })
}

/**
 * Drop the workspace's remote vector collection (`cognia_project_{projectId}`).
 * The Dexie `projectChunks` rows are already gone (dropped in the cascade
 * transaction above); this removes the vectors from the configured backend so
 * a deleted workspace doesn't leave the user's (redacted) content resident in
 * a third-party store — and so a re-created project reusing the id can't hit
 * stale vectors.
 *
 * With no vector backend configured this is a no-op; deleting needs no
 * embedding credentials. An unreachable backend throws, and the cascade
 * reports the collection as residue rather than letting it pass as removed.
 * The dynamic import keeps `lib/db` free of a static dependency on the
 * project-knowledge module.
 */
async function purgeProjectVectorCollection(
  projectId: string,
  scope: ReturnType<typeof captureProjectRemovalScope>
): Promise<void> {
  const { dropProjectVectorCollection } = await import("@/lib/project-knowledge/ingest/persist")
  await dropProjectVectorCollection(projectId, scope)
}
