/**
 * Dexie persistence layer for chat sessions, workspace session queries, and
 * engine session bindings.
 *
 * Provides session creation, scoped listing, conversation counts, pinning,
 * branch selection, host/model updates, SDK link clearing, and import freezing.
 */
import { tombstoneAgentTurnOperations } from "./shared-run-journal"
import { measureOperation } from "@/lib/perf/operation-performance"
import { waitForModelSelection } from "@/lib/chat/model-selection"
import Dexie, { type Transaction } from "dexie"
import type { UIMessage } from "ai"
import type {
  ChatSession,
  EngineSession,
  EngineSessionLink,
  EngineSessionStorage,
} from "@cognia/agent-config-types"
import { loggers } from "@cognia/logging"
import { captureDatabaseScope, getDb, withDbReopenRetry } from "./schema"
import { getDefaultPreset, recordPresetUsage } from "./prompt-presets"
import { buildAutoApplySessionPatch } from "@/lib/presets/apply-to-session"
import {
  commitMessageDelta,
  invalidatePersistSnapshot,
  prepareMessageDelta,
  stampSessionLastMessage,
} from "./messages"
import { collectUnreferencedMessageMedia } from "./message-media-refs"
import {
  listKeptSourceIdsForSessions,
  preserveGeneratedVideoRecords,
  type KeptSessionSources,
} from "./files-library-items"
import {
  artifactSourceTables,
  deleteArtifactSourcesInTransaction,
  installedArtifactSources,
  loadedArtifactSources,
} from "./document-sources"
import { isLibraryItemKept, libraryItemKey } from "./files-library-types"
import { clearTemporarySessionAssets } from "./session-assets"
import { clearDraft } from "./chat-drafts"
import { removeSessionProjections, searchProjectionStores } from "./chat-search-text"
import { recordTombstones } from "./tombstones"
import { deletePlansForSessionsInTransaction } from "./plans"
import { DEFAULT_PROJECT_ID, rehomeRemovedSession, resolveScopeProjectId } from "./project-scope"
import { getSettings } from "./settings"
import { thinkingLevelPatch } from "@/lib/ai/thinking-level"
import { resolveAppDefaultModel } from "@/lib/ai/app-default-model"
import { buildCoherentSessionModelPatch } from "@/lib/ai/model-options"
import {
  externalAgentIdFromProviderId,
  isGatewaySessionLink,
  managedGatewayLinksOf,
} from "@/lib/ai/agent/external/session/session-models"
import {
  sidecarForkOf,
  withExternalConversation,
  withSidecarConversation,
  withRewindableConversation,
  withoutSidecarConversation,
  type SidecarEngine,
} from "@/lib/chat/engine-session"
import { markSessionRemoved } from "@/lib/chat/search/indexer"
import { finishMemoryRevocation } from "@/lib/memory/lifecycle/claim-deletion-closure"
import { revokeSessionMemoryInTransaction, sessionMemoryDeletionTables } from "./memory-governance"
import { publishTranscriptRevision } from "@/lib/chat/transcript/revision-events"
import { runSessionReleaseHooks } from "./session-release-hooks"
import {
  assertSessionMoveTarget,
  assertSessionWorkspaceLeaseFree,
  assertSessionWritable,
  type SessionWriteOperation,
} from "@/lib/chat/session-write-guard"
import { filterExposedSessions } from "@/lib/chat/session-exposure"
import { stampOrganizationalWrite } from "./session-row-stamps"
import { surfaceBindingKey } from "@/lib/context-workbench/resource-session"
import {
  inheritableComposition,
  inheritableExecutionContext,
} from "@/lib/chat/session-config-inheritance"
import {
  readVerifiedSessionListRows,
  unassignedSessionIds,
  type SessionListReadCache,
} from "./session-list"
import { isTauri } from "@/lib/platform/detect"
import { projectContentsRemoved } from "@/lib/workspace/workspace-removal"
import { publishChatLifecycleEvent } from "@/lib/chat/lifecycle-events"
import { sameTaskWorkspaceOrigin } from "@/lib/task-workspace/origin"
import { newRowId } from "./row-id"
import {
  attachedLifecycleOwner,
  selectAutoArchiveCandidates,
  type AutoArchiveClaim,
} from "@/lib/chat/auto-archive"

export interface SessionPersistenceScope {
  db: ReturnType<typeof getDb>
  assertActive(): void
  /** Storage cleanup may own only local rows in a mixed native database. */
  assertSessionsDeletable?(ids: readonly string[]): Promise<void>
  allowsCleanupRow?(table: string, row: unknown): boolean
}

function newId() {
  return newRowId("s")
}

async function assertSessionsWritable(
  db: ReturnType<typeof getDb>,
  ids: readonly string[],
  operation: SessionWriteOperation
): Promise<void> {
  for (const session of await db.sessions.bulkGet([...new Set(ids)])) {
    assertSessionWritable(session, operation)
  }
}

/**
 * **Unscoped** — every session across all workspaces. This is the explicit
 * cross-workspace escape hatch: keep using it for data backup/export, desktop
 * "export all chats", and subscription usage aggregation (billing is
 * profile-level, not per-workspace). Working-set surfaces (the chat sidebar,
 * `/sessions`) must use {@link listScopedSessions} instead so a workspace can't
 * see another's chats.
 */
export function listSessions(): Promise<ChatSession[]> {
  return measureOperation("storage.sessions.list", () => listSessionsNow())
}

async function listSessionsNow(): Promise<ChatSession[]> {
  return getDb().sessions.orderBy("updatedAt").reverse().toArray()
}

/**
 * **Unscoped** — every hidden subagent session plus the parent each one hangs
 * off, across all workspaces. This is the read behind the global agent thread
 * browser (ADR-0108, `lib/agent/thread-browser.ts:buildAgentThreadForest`),
 * which by design spans projects: opening a child navigates to its project.
 *
 * Reads only the `kind` index plus a `bulkGet` of the parents rather than the
 * whole table, because the browser is a status-bar segment mounted on every
 * desktop route and its live query re-runs on each session write. Both reads
 * are Dexie promises, so the `await` between them keeps the liveQuery zone.
 */
export async function listAgentThreadSessions(): Promise<ChatSession[]> {
  const db = getDb()
  const children = await db.sessions.where("kind").equals("subagent").toArray()
  if (children.length === 0) return []
  const parentIds = Array.from(
    new Set(
      children
        .map((child) => child.parentSessionId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    )
  )
  const parents = parentIds.length > 0 ? await db.sessions.bulkGet(parentIds) : []
  return [
    ...children,
    ...parents.filter((row): row is ChatSession => row !== undefined && row.kind !== "subagent"),
  ]
}

/**
 * Sessions for one workspace, newest-first. Defaults to the active project via
 * the central scope helper. The chat sidebar and other working-set surfaces
 * read through here so workspaces stay isolated. Uses the `[projectId+updatedAt]`
 * compound index (Dexie v86).
 */
export function listScopedSessions(projectId?: string): Promise<ChatSession[]> {
  return measureOperation("storage.sessions.list", () => listScopedSessionsNow(projectId))
}

async function listScopedSessionsNow(projectId?: string): Promise<ChatSession[]> {
  // liveQuery zone-safety: when the caller already knows the workspace (the
  // chat sidebar always passes it), the Dexie read below must start *before*
  // any `await` — awaiting a native promise (resolveScopeProjectId is a plain
  // async fn) drops Dexie's liveQuery dependency-tracking zone, so writes such
  // as `setSessionOrder` would never re-emit and the sidebar would keep the
  // stale order (the drag-reorder "snap back" bug).
  const pid = projectId || (await resolveScopeProjectId())
  return getDb()
    .sessions.where("[projectId+updatedAt]")
    .between([pid, Dexie.minKey], [pid, Dexie.maxKey])
    .reverse()
    .toArray()
}

/**
 * The sessions a workspace's conversation list shows: its own, plus every
 * session that belongs to no workspace at all.
 *
 * A session without a `projectId` is not "another workspace's". Two kinds
 * exist: conversations that predate workspace isolation, and — the whole
 * history of a paired web or phone client — rows materialized from the host's
 * state stream, which never carries a workspace (`lib/sync/host-state-service`).
 * `listScopedSessions` reads through `[projectId+updatedAt]`, an index those
 * rows are not in, so a list scoped by it showed a paired client no
 * conversations at all, and a long-time user none of their oldest. A
 * conversation of no workspace is shown in whichever workspace is open —
 * the same reading `folderAcceptsSession` gives a missing `projectId`.
 *
 * Missing workspace keys are absent from the project index. Subtract its
 * primary keys from the table's keys before loading those rows, so finding
 * legacy sessions does not decrypt every other workspace's session content.
 * Both reads start before the first `await`, for the liveQuery zone-safety
 * reason `listScopedSessions` spells out. Newest-first, like the scoped read.
 */
export function listWorkspaceSessions(projectId: string): Promise<ChatSession[]> {
  return measureOperation("storage.sessions.list", () => listWorkspaceSessionsNow(projectId))
}

/** List rows only; panes, exports and handoffs must read their full session. */
export async function listSessionListRows(
  projectId?: string,
  cache?: SessionListReadCache
): Promise<ChatSession[]> {
  // Shells only pass nonempty workspace ids. Preserve the legacy API's
  // overlapping empty-project ranges for callers that explicitly pass "".
  if (projectId === "") return listWorkspaceSessions(projectId)
  const db = getDb()
  const rows = await readVerifiedSessionListRows(db, projectId, cache)
  if (rows === undefined)
    return projectId === undefined ? listSessions() : listWorkspaceSessions(projectId)
  return rows.map(({ workspaceKey: _workspaceKey, ...row }) => row)
}

async function listWorkspaceSessionsNow(projectId: string): Promise<ChatSession[]> {
  const db = getDb()
  const [scoped, unscoped] = await Promise.all([
    db.sessions
      .where("[projectId+updatedAt]")
      .between([projectId, Dexie.minKey], [projectId, Dexie.maxKey])
      .reverse()
      .toArray(),
    db.transaction("r", db.sessions, async () => {
      const ids = await unassignedSessionIds(db.sessions)
      if (!ids.length) return []
      const rows = await db.sessions.bulkGet(ids)
      return rows.filter((row): row is ChatSession => row !== undefined && !row.projectId)
    }),
  ])
  if (unscoped.length === 0) return scoped
  return [...scoped, ...unscoped].sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * The ids of {@link listWorkspaceSessions}, read over primary keys only: the
 * scoped rows by the `projectId` index, plus every row with no workspace,
 * which every workspace lists. For a filter that needs membership and not the
 * rows (the tray panel's workspace scope, ADR-0225 §8), this reads no session
 * body at all, so a live query over it costs keys on each session write.
 */
export async function listWorkspaceSessionIds(projectId: string): Promise<string[]> {
  const db = getDb()
  return db.transaction("r", db.sessions, async () => {
    const [scopedHere, unassigned] = await Promise.all([
      db.sessions.where("projectId").equals(projectId).primaryKeys(),
      unassignedSessionIds(db.sessions),
    ])
    return [...scopedHere, ...unassigned]
  })
}

export interface WorkspaceConversationCounts {
  conversations: number
  messages: number
}

/**
 * How many conversations a workspace has, and how many messages they hold,
 * over one set: the conversations its chat list shows, i.e.
 * {@link listWorkspaceSessions} less the embedded ones no list shows (subagent
 * transcripts, resource workbenches, workflow editors —
 * `lib/chat/session-exposure.ts`). One read for both, so the two numbers always
 * describe the same conversations.
 *
 * Counted from the tables because `Project.messageCount` is written as 0 at
 * creation and never again, and `Project.sessionIds` misses every conversation
 * of no workspace that the chat list shows. Messages take one `sessionId` index
 * count per conversation: each is a native IndexedDB `count(range)` that reads
 * no rows, where a single `anyOf` count walks every matching key with a
 * cursor, and a live query re-runs this on every message write, a streaming
 * reply's included.
 */
export async function countWorkspaceConversations(
  projectId: string
): Promise<WorkspaceConversationCounts> {
  const db = getDb()
  const sessions = filterExposedSessions(await listWorkspaceSessions(projectId), "main-list")
  const counts = await Promise.all(
    sessions.map((session) => db.messages.where("sessionId").equals(session.id).count())
  )
  return {
    conversations: sessions.length,
    messages: counts.reduce((sum, count) => sum + count, 0),
  }
}

/**
 * How many chat sessions exist on this device, across every workspace.
 *
 * Exists for the onboarding gate (ADR-0122), which asks only "has this person
 * ever had a conversation here?" — a long-time user whose settings row predates
 * the structured onboarding record is identified by having chats, not by any
 * stored flag. Counting in Dexie rather than materializing {@link listSessions}
 * keeps that question off the boot path's allocation budget.
 *
 * Deliberately unscoped: a session in *any* workspace proves the user is not
 * on their first run.
 */
export async function countSessions(): Promise<number> {
  return getDb().sessions.count()
}

export async function getSession(id: string): Promise<ChatSession | undefined> {
  return getDb().sessions.get(id)
}

/**
 * Rows for a known set of ids, missing ones dropped. One indexed `bulkGet`
 * rather than N `get`s, because the session power coordinator re-runs this for
 * every conversation with a turn in flight.
 */
export async function getSessionsByIds(ids: readonly string[]): Promise<ChatSession[]> {
  if (ids.length === 0) return []
  const rows = await getDb().sessions.bulkGet([...ids])
  return rows.filter((row): row is ChatSession => row !== undefined)
}

/**
 * Create a fresh chat session row. When the caller provides no character or
 * team and no override fields, the user's default preset (if any) is auto-
 * applied — its `content` becomes the session's `systemPrompt`, and any of
 * `model` / `permissionMode` / `workingDir` the preset carries are copied
 * across. The preset's `usageCount` / `lastUsedAt` are updated as well.
 *
 * Auto-apply only touches fields that are still empty on `partial`; any
 * caller-provided value wins. Failures looking up the default preset are
 * swallowed — auto-apply is a convenience, not a load-bearing invariant.
 *
 * Auto-apply intentionally only fills the four ChatSession-row fields above.
 * Tool / MCP / skill / agent-mode preset overrides require explicit user
 * action via the chat-header config sheet; rolling them into session
 * creation would couple this helper to the agent-mode store and several
 * stores at once with no UI surface to undo it.
 *
 * Every other field of `partial` is written through verbatim by spreading
 * onto the row literal below so new `ChatSession` columns are seedable
 * automatically without maintaining a parallel field allowlist.
 */
export async function createSession(
  partial?: Partial<Omit<ChatSession, "id" | "createdAt" | "updatedAt" | "workingSet">>,
  scope?: SessionPersistenceScope,
  creation?:
    { id: string; initialMessage?: UIMessage } | { id?: undefined; initialMessage: UIMessage }
): Promise<ChatSession> {
  const ownerScope = scope ?? captureDatabaseScope()
  ownerScope.assertActive()
  await waitForModelSelection(null)
  ownerScope.assertActive()
  if (partial && Object.prototype.hasOwnProperty.call(partial, "workingSet")) {
    throw new Error("Working set changes must use mutateSessionWorkingSet")
  }
  const now = Date.now()

  let autoApplied: {
    systemPrompt?: string
    model?: string
    providerOverride?: string
    permissionMode?: ChatSession["permissionMode"]
    workingDir?: string
  } = {}
  let autoAppliedPresetId: string | undefined

  // A forked session carries its parent's own configuration and engine link;
  // never auto-apply a default preset or global auto/external defaults onto it.
  const isForkedSeed = partial?.engineSession !== undefined
  const shouldAutoApply =
    !isForkedSeed &&
    !partial?.characterId &&
    !partial?.teamId &&
    !partial?.systemPrompt &&
    !partial?.model &&
    !partial?.permissionMode &&
    !partial?.workingDir

  if (shouldAutoApply) {
    try {
      const def = await getDefaultPreset()
      if (def) {
        const { providerId, ...patch } = buildAutoApplySessionPatch(def, partial ?? {})
        autoApplied = { ...patch, providerOverride: providerId }
        autoAppliedPresetId = def.id
      }
    } catch (err) {
      // Non-fatal — log via console.warn so test runs surface unexpected errors
      // but production flows continue without a default applied.
      console.warn("createSession: default preset auto-apply failed", err)
    }
    ownerScope.assertActive()
  }

  // Stamp the owning workspace (Workspace isolation, Dexie v86). An explicit
  // `partial.projectId` wins (e.g. a connector inbound that resolved the
  // conversation's workspace); otherwise the active project — never null.
  // Keep the workspace and model choices from the same settings revision.
  // With an explicit workspace the remaining lookups are best effort.
  let defaults = partial?.projectId ? undefined : await getSettings(scope)
  ownerScope.assertActive()
  const projectId = await resolveScopeProjectId(partial?.projectId, scope, defaults)
  ownerScope.assertActive()

  // The app-wide thinking tier is stamped onto the row. Stamping is what makes the composer's control able to SHOW the default: a
  // send-time fallback never reaches the session row, so the chip would read
  // "Auto" while turns quietly ran at another depth. Owning the value also
  // makes editing it an ordinary per-session write instead of a fight with a
  // fallback, and keeps `ultracode`'s workflow-tool coupling — which keys on
  // `session.thinkingLevel` — working from the first turn.
  //
  // An explicit `partial` always wins (branch/fork/import carry their source's
  // tier), and the read is best-effort: a settings failure must not stop a
  // conversation from being created.
  let defaultTier: ReturnType<typeof thinkingLevelPatch> | undefined
  const inheritThinking = partial?.thinkingLevel === undefined && partial?.effort === undefined
  if (!isForkedSeed && (partial?.model === undefined || inheritThinking)) {
    try {
      const settings = (defaults ??= await getSettings(scope))
      const appHasDefault =
        (settings.autoRouting?.enabled && settings.autoRouting.defaultSelection === "auto") ||
        resolveAppDefaultModel(settings).model !== undefined
      if (partial?.model === undefined && (appHasDefault || partial?.providerOverride)) {
        // The app's default, Auto included, outranks the default preset's
        // model while the rest of the preset is kept, and so does a provider
        // the caller named. The row stays unpinned: a stamped "auto" would read
        // as the user's own pick and outrank the conversation's character and a
        // team member's model.
        autoApplied.model = undefined
        autoApplied.providerOverride = undefined
      } else if (partial?.model === undefined && autoApplied.model) {
        const { model, providerOverride } = buildCoherentSessionModelPatch({
          nextModel: autoApplied.model,
          nextProvider: autoApplied.providerOverride,
          session: {},
          settings,
        })
        Object.assign(autoApplied, { model, providerOverride })
      }
      const level = settings.defaultThinkingLevel
      if (inheritThinking && level) defaultTier = thinkingLevelPatch(level)
    } catch (err) {
      console.warn("createSession: default model/thinking level lookup failed", err)
    }
    ownerScope.assertActive()
  }

  // The per-agent model choices made before this conversation existed.
  //
  // The composer offers an agent's models (its own, and Cognia's through the
  // gateway) on a brand-new chat, because the runtime lane is resolved from
  // the app-wide selection when there is no row to ask. With no row, the
  // picker records the choice in `AppSettings.externalAgentModelDefaults`, and
  // this is where it lands on the row the external send path reads. Without
  // it the very first turn ran on whatever the agent happens to boot with.
  //
  // Stored in its own column, never in `model` / `providerOverride`: those
  // belong to the built-in lane, and a value meant for an agent there is
  // either replayed at a provider that never offered it or read as a Cognia
  // binding the user never chose.
  //
  // An install that still holds the legacy app-default marker
  // (`defaultProvider` = `cognia:external-agent:<id>`) has it carried over as
  // that agent's native pick, so the default it chose keeps applying without
  // ever being written into `model` / `providerOverride` again.
  let agentModels: ChatSession["externalAgentModels"] | undefined
  if (!isForkedSeed && partial?.externalAgentModels === undefined) {
    try {
      const settings = defaults ?? (await getSettings(scope))
      const legacyModel = settings?.defaultModel?.trim()
      const legacyAgentId = externalAgentIdFromProviderId(settings?.defaultProvider)
      const inherited: NonNullable<ChatSession["externalAgentModels"]> = {
        ...(legacyModel && legacyAgentId
          ? { [legacyAgentId]: { kind: "native" as const, modelId: legacyModel } }
          : {}),
        ...(settings?.externalAgentModelDefaults ?? {}),
      }
      if (Object.keys(inherited).length > 0) agentModels = inherited
    } catch (err) {
      console.warn("createSession: external-agent default model lookup failed", err)
    }
    ownerScope.assertActive()
  }

  const session: ChatSession = {
    // Spread all caller-seeded fields verbatim so the runtime matches the
    // `Partial<Omit<ChatSession, …>>` signature and newly added `ChatSession`
    // columns (e.g. `providerOverride`, `squadId`, `accountId`, `toolFilter`,
    // `outputStyle`, `executionPolicy`, `sandboxTier`) are never silently
    // dropped on create or fork. `buildChildRow` in
    // `lib/chat/branch-session.ts` remains the reference for which columns
    // constitute a session's configuration.
    ...(partial ?? {}),
    // Owned by this function, so they always win over the spread above.
    id: creation?.id ?? newId(),
    projectId,
    title: partial?.title ?? "New chat",
    kind: partial?.kind ?? "direct",
    model: partial?.model ?? autoApplied.model,
    ...(partial?.providerOverride !== undefined
      ? { providerOverride: partial.providerOverride }
      : autoApplied.providerOverride !== undefined
        ? { providerOverride: autoApplied.providerOverride }
        : {}),
    ...(agentModels ? { externalAgentModels: agentModels } : {}),
    systemPrompt: partial?.systemPrompt ?? autoApplied.systemPrompt,
    workingDir: partial?.workingDir ?? autoApplied.workingDir,
    permissionMode: partial?.permissionMode ?? autoApplied.permissionMode,
    activePresetId: partial?.activePresetId ?? autoAppliedPresetId,
    // Both halves always move together — see `thinkingLevelPatch`, the only
    // supported writer of the pair.
    effort: partial?.effort ?? defaultTier?.effort,
    thinkingLevel: partial?.thinkingLevel ?? defaultTier?.thinkingLevel,
    createdAt: now,
    updatedAt: now,
  }
  ownerScope.assertActive()
  // A host-derived identity is insert-only: concurrent creators must never
  // overwrite the winner's transcript/runtime fields or publish another create.
  const db = scope?.db ?? getDb()
  // Two first events of one integration thread both get here. The key is looked
  // up in the transaction that writes, so the second takes the first's
  // conversation instead of opening another.
  let threadHolder: ChatSession | undefined
  const initial = creation?.initialMessage
  const prepared = initial
    ? await prepareMessageDelta(session.id, { upserts: [initial], requireSession: true, scope })
    : undefined
  ownerScope.assertActive()
  const write = async () => {
    if (session.integrationThreadKey) {
      threadHolder = await findIntegrationSession(session.integrationThreadKey, db)
      if (threadHolder) return
    }
    ownerScope.assertActive()
    await (creation ? db.sessions.add(session) : db.sessions.put(session))
    if (prepared && initial) {
      await commitMessageDelta(session.id, prepared)
      const message = await db.messages.get(initial.id)
      if (!message) throw new Error("The initial message was not stored")
      await stampSessionLastMessage(session.id, message, { scope })
      Object.assign(session, await db.sessions.get(session.id))
      ownerScope.assertActive()
    }
  }
  const includeProjects = canJoinProjects(db)
  if (includeProjects || prepared) {
    const tables = [
      db.sessions,
      ...(includeProjects ? [db.projects] : []),
      ...(prepared ? [db.messages, db.messageMediaRefs] : []),
    ]
    await db.transaction("rw", tables, async () => {
      // A removal that moved this workspace's contents and then stopped keeps
      // the row until it is retried, and the retry does not look at contents
      // again. Read under the same lock that records the move, so a
      // conversation asked for by its old id lands where the others went (W08).
      const owner = includeProjects ? await db.projects.get(projectId) : undefined
      if (projectContentsRemoved(owner)) {
        rehomeRemovedSession(session, DEFAULT_PROJECT_ID)
      }
      await write()
    })
  } else await write()
  ownerScope.assertActive()
  if (threadHolder) return threadHolder
  publishChatLifecycleEvent(
    { type: "session-created", sessionId: session.id },
    Dexie.currentTransaction
  )
  if (autoAppliedPresetId) {
    // Wait for the usage bump so the "Recent" filter in the section reflects
    // this session immediately. The cost is one extra Dexie update per
    // creation; it's bounded and not on the chat hot path.
    await recordPresetUsage(autoAppliedPresetId, scope).catch(() => undefined)
    ownerScope.assertActive()
  }
  return session
}

/** The conversation an integration thread is kept in, if it still exists. */
export function findIntegrationSession(
  threadKey: string,
  db: ReturnType<typeof getDb> = getDb()
): Promise<ChatSession | undefined> {
  return db.sessions.where("integrationThreadKey").equals(threadKey).first()
}

/** Whether a session write may read `projects`: no, inside a transaction that does not hold it. */
function canJoinProjects(db: ReturnType<typeof getDb>): boolean {
  return Boolean(
    db.projects &&
    (!Dexie.currentTransaction || Dexie.currentTransaction.storeNames.includes("projects"))
  )
}

export async function updateSession(
  id: string,
  patch: Partial<Omit<ChatSession, "id" | "createdAt" | "workingSet">>
): Promise<void> {
  if (Object.prototype.hasOwnProperty.call(patch, "workingSet")) {
    throw new Error("Working set changes must use mutateSessionWorkingSet")
  }
  await withDbReopenRetry(async () => {
    const db = getDb()
    let previous: ChatSession | undefined
    const canReadProjects = canJoinProjects(db)
    const tables = canReadProjects ? [db.sessions, db.projects] : [db.sessions]
    await db.transaction("rw", tables, async () => {
      previous = await db.sessions.get(id)
      if (!previous) throw new Error(`Session ${id} not found`)
      if (canReadProjects) await assertSessionWorkspaceLeaseFree(previous, "metadata", db)
      else assertSessionWritable(previous, "metadata")
      if (patch.projectId && patch.projectId !== previous.projectId) {
        const target = canReadProjects ? await db.projects.get(patch.projectId) : undefined
        assertSessionMoveTarget(patch.projectId, target)
      }
      await db.sessions.update(id, { ...patch, updatedAt: Date.now() })
    })
    if (previous)
      publishChatLifecycleEvent(
        { type: "session-updated", previous, current: { ...previous, ...patch } },
        Dexie.currentTransaction
      )
  })
}

/**
 * Rebinding explicitly discards Host-owned runtime and working-copy handles.
 * `keepWorkspace` is for a first binding to the Host that already owns those
 * handles: the row's execution context, folder and resume ids stay as they are.
 */
export async function updateSessionHostBinding(
  id: string,
  hostBinding: NonNullable<ChatSession["hostBinding"]>,
  options: { onlyIfUnbound?: boolean; keepWorkspace?: boolean } = {}
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.sessions, async () => {
    const previous = await db.sessions.get(id)
    if (!previous) throw new Error("Session no longer exists")
    if (getDb() !== db) throw new Error("Session database changed")
    if (options.onlyIfUnbound && previous.hostBinding) return
    if (options.keepWorkspace && !previous.hostBinding) {
      await updateSession(id, { hostBinding })
      return
    }
    const changed = previous.hostBinding
      ? !sameTaskWorkspaceOrigin(previous.hostBinding.origin, hostBinding.origin) ||
        previous.hostBinding.workspaceRoot !== hostBinding.workspaceRoot
      : hostBinding.origin.kind === "remote"
    await updateSession(id, {
      hostBinding,
      ...(changed
        ? {
            workingDir: hostBinding.workspaceRoot,
            executionContext: undefined,
            engineSession: withoutSidecarConversation(previous.engineSession),
          }
        : hostBinding.workspaceRoot
          ? { workingDir: hostBinding.workspaceRoot }
          : {}),
    })
  })
}

/** Merge one Agent's choice against the current row, preserving concurrent choices. */
export async function updateSessionAgentModel(
  id: string,
  agentId: string,
  choice: NonNullable<ChatSession["externalAgentModels"]>[string]
): Promise<void> {
  await withDbReopenRetry(async () => {
    const db = getDb()
    await db.transaction("rw", db.sessions, async () => {
      const session = await db.sessions.get(id)
      assertSessionWritable(session, "metadata")
      await db.sessions.update(id, {
        externalAgentModels: { ...session?.externalAgentModels, [agentId]: choice },
        updatedAt: Date.now(),
      })
    })
  })
}

/** Atomic append: simultaneous admissions cannot lose another Host's cleanup barrier. */
export async function recordSessionDeliverySourceHost(
  id: string,
  host: NonNullable<ChatSession["deliverySourceHosts"]>[number],
  scope: SessionPersistenceScope
): Promise<void> {
  scope.assertActive()
  await scope.db.transaction("rw", scope.db.sessions, async () => {
    scope.assertActive()
    const session = await scope.db.sessions.get(id)
    scope.assertActive()
    if (!session) throw new Error("delivery_source_conversation_missing")
    assertSessionWritable(session, "metadata")
    const hosts = session.deliverySourceHosts ?? []
    if (!hosts.some((existing) => JSON.stringify(existing) === JSON.stringify(host))) {
      await scope.db.sessions.update(id, {
        deliverySourceHosts: [...hosts, host],
        updatedAt: Date.now(),
      })
    }
    scope.assertActive()
  })
}

/**
 * Set the pinned state for a session batch in one transaction.
 *
 * `updatedAt` remains the sync cursor, so the metadata change must advance it.
 * Before doing that, preserve the row's current display-recency timestamp in
 * `lastMessageAt` when no message boundary has populated it yet. Conversation
 * lists use that activity timestamp, preventing pin/unpin from making an old
 * conversation look newly active while still allowing companion sync to see
 * the write. A single collection `modify` makes the batch all-or-nothing.
 */
export async function bulkSetSessionsPinned(
  ids: readonly string[],
  pinned: boolean
): Promise<void> {
  if (ids.length === 0) return
  const uniqueIds = [...new Set(ids)]
  const now = Date.now()
  await withDbReopenRetry(async () => {
    const db = getDb()
    await db.transaction("rw", db.sessions, async () => {
      await assertSessionsWritable(db, uniqueIds, "metadata")
      await db.sessions
        .where("id")
        .anyOf(uniqueIds)
        .modify((session) => {
          session.pinned = pinned
          stampOrganizationalWrite(session, now)
        })
    })
  })
}

/** Persist the selected sibling for one branch group and invalidate summaries. */
export async function setSessionActiveBranchSelection(
  sessionId: string,
  branchGroupId: string,
  messageId: string
): Promise<void> {
  if (!sessionId || !branchGroupId || !messageId) return
  const db = getDb()
  let revision: number | null = null
  await withDbReopenRetry(() =>
    db.transaction("rw", db.sessions, async () => {
      const session = await db.sessions.get(sessionId)
      if (!session) return
      assertSessionWritable(session, "metadata")
      if (session.activeBranchByGroup?.[branchGroupId] === messageId) return
      const nextRevision = (session.transcriptRevision ?? 0) + 1
      await db.sessions.update(sessionId, {
        activeBranchByGroup: {
          ...(session.activeBranchByGroup ?? {}),
          [branchGroupId]: messageId,
        },
        transcriptRevision: nextRevision,
        updatedAt: Date.now(),
      })
      revision = nextRevision
    })
  )
  if (revision !== null) await publishTranscriptRevision(sessionId, revision)
}

/**
 * Drop the sidecar conversation from the row. Used by the workflow-editor
 * chat-tab's "Clear conversation" action so the next send starts a fresh
 * SDK query (no resume, no carried-over context). Implemented via
 * Dexie's `modify` so an emptied pointer is `delete`d outright; passing
 * `undefined` through `update()` would leave the value intact.
 */
export async function clearSessionSdkLink(id: string): Promise<void> {
  assertSessionWritable(await getDb().sessions.get(id), "continue-run")
  await getDb()
    .sessions.where("id")
    .equals(id)
    .modify((s) => {
      const next = withoutSidecarConversation(s.engineSession)
      if (next) s.engineSession = next
      else delete s.engineSession
      s.updatedAt = Date.now()
    })
}

/**
 * Drop a freshly-branched session's one-shot context seed. Called by
 * `resolveSendOptions` once the seed has been injected as `appendSystemPrompt`
 * on the first send, so it is never re-injected on later turns. Uses Dexie's
 * `modify` so the field is `delete`d outright (passing `undefined` through
 * `update()` would leave it intact). See `lib/chat/branch-session.ts`.
 */
export async function clearBranchSeed(id: string): Promise<void> {
  assertSessionWritable(await getDb().sessions.get(id), "continue-run")
  await getDb()
    .sessions.where("id")
    .equals(id)
    .modify((s) => {
      delete s.branchSeed
      s.updatedAt = Date.now()
    })
}

/**
 * Mark an imported (`import:*`) session as owned by Cognia (ADR-0062 fidelity
 * upgrade). Called once, on the user's first continuation of an imported
 * session, so the fs-watch re-import guard (`applyImportedMerged`) stops
 * mirroring source-side edits and can never clobber the continued thread.
 * Idempotent — re-freezing a frozen row is a no-op write.
 */
export async function freezeImportedSession(id: string): Promise<void> {
  await getDb()
    .sessions.where("id")
    .equals(id)
    .modify((s) => {
      s.importFrozen = true
      s.importOwnership = "cognia-owned"
    })
}

export interface BindImportedNativeRuntimeOptions {
  db?: ReturnType<typeof getDb>
  expectedScope?: import("./schema").DatabaseScopeSnapshot
  expectedOwnership?: ChatSession["importOwnership"]
  expectedNativeSessionId?: string
  expectedSourceRevision?: string
}

/**
 * Transfer continuation of an imported mirror to its original runtime after a
 * successful, capability-gated resume handshake. Validates DB scope, ownership,
 * native session identity, and source revision atomically inside one transaction
 * so a concurrent continuation, re-import, or account switch cannot produce a
 * mismatched binding.
 */
export async function bindImportedSessionToNativeRuntime(
  id: string,
  binding: NonNullable<ChatSession["importRuntimeBinding"]>,
  options: BindImportedNativeRuntimeOptions = {}
): Promise<void> {
  const db = options.db ?? getDb()
  options.expectedScope?.assertActive()
  await db.transaction("rw", [db.sessions], async () => {
    options.expectedScope?.assertActive()
    const current = await db.sessions.get(id)
    if (!current) {
      throw new Error(`Imported session ${id} no longer exists`)
    }
    if (
      options.expectedOwnership !== undefined &&
      current.importOwnership !== options.expectedOwnership
    ) {
      throw new Error(
        `Session ${id} ownership changed concurrently (expected ${options.expectedOwnership}, found ${current.importOwnership ?? "none"})`
      )
    }
    if (
      options.expectedNativeSessionId &&
      current.importRuntimeBinding?.nativeSessionId &&
      current.importRuntimeBinding.nativeSessionId !== options.expectedNativeSessionId
    ) {
      throw new Error(
        `Session ${id} native binding changed concurrently (${current.importRuntimeBinding.nativeSessionId})`
      )
    }
    if (
      options.expectedSourceRevision &&
      current.importSourceRevision &&
      current.importSourceRevision !== options.expectedSourceRevision
    ) {
      throw new Error(
        `Session ${id} source revision changed during resume handshake (${current.importSourceRevision})`
      )
    }
    await db.sessions.update(id, {
      importRuntimeBinding: binding,
      importOwnership: "native-bound",
      // Runtime events own subsequent turns; file-watch echoes use different
      // ids and cannot safely be merged into this live transcript.
      importFrozen: true,
      ...(binding.nativeSessionId && binding.agentConfigId
        ? {
            engineSession: withExternalConversation(
              current.engineSession,
              { agentId: binding.agentConfigId, nativeId: binding.nativeSessionId },
              current.engineSession?.retained ?? []
            ),
          }
        : {}),
      ...(binding.cwd ? { workingDir: binding.cwd } : {}),
      updatedAt: Date.now(),
    })
  })
}

/**
 * Clear the "the source moved after we froze this" flag (ADR-0062), once the
 * user has seen the badge in the chat header. Idempotent.
 *
 * `importSourceDigest` is deliberately NOT cleared: it records what the source
 * looked like when we last observed it, so a LATER change re-raises the flag
 * while this same, already-acknowledged one does not.
 */
export async function acknowledgeImportDivergence(id: string): Promise<void> {
  await getDb()
    .sessions.where("id")
    .equals(id)
    .modify((s) => {
      delete s.importDiverged
      delete s.importDivergedAt
    })
}

/**
 * Sessions whose lifetime is owned by `rootIds`: attached children (ADR-0204)
 * and, with `includeSideChats`, the side chats bound to them.
 *
 * Side chats carry no `parentSessionId` — they are linked via
 * `surfaceBindingKey` — so deletion passes `includeSideChats: true` to avoid
 * leaving orphaned, unreachable side chats and messages behind. Archive omits
 * the flag so an archived conversation keeps its side chats when restored.
 */
async function listOwnedAttachedDescendantIds(
  db: ReturnType<typeof getDb>,
  rootIds: readonly string[],
  {
    includeSideChats = false,
    attachedRows,
  }: { includeSideChats?: boolean; attachedRows?: ChatSession[] } = {}
): Promise<string[]> {
  const uniqueRootIds = [...new Set(rootIds)]
  const existingRoots = (await db.sessions.bulkGet(uniqueRootIds)).flatMap((row) =>
    row ? [row.id] : []
  )
  const seen = new Set(existingRoots)
  const descendants: string[] = []
  let frontier = existingRoots

  while (frontier.length > 0) {
    // Encrypted cursors hold their transaction while decrypting. Keep reads
    // sequential so two cursor holds cannot wait on each other in the cascade.
    const children = await db.sessions.where("parentSessionId").anyOf(frontier).toArray()
    const sideChats = includeSideChats
      ? await db.sessions
          .where("surfaceBindingKey")
          .anyOf(frontier.map((id) => surfaceBindingKey({ kind: "session", sessionId: id })))
          .primaryKeys()
      : []
    const next: string[] = []
    for (const child of children) {
      if (seen.has(child.id) || !attachedLifecycleOwner(child)) {
        continue
      }
      attachedRows?.push(child)
      seen.add(child.id)
      descendants.push(child.id)
      next.push(child.id)
    }
    for (const id of sideChats as string[]) {
      if (seen.has(id)) continue
      seen.add(id)
      descendants.push(id)
      next.push(id)
    }
    frontier = next
  }

  return descendants
}

async function closeOwnedAttachedDescendants(
  db: ReturnType<typeof getDb>,
  rootIds: readonly string[],
  now: number
): Promise<void> {
  const descendantIds = await listOwnedAttachedDescendantIds(db, rootIds)
  if (descendantIds.length === 0) return
  await db.sessions
    .where("id")
    .anyOf(descendantIds)
    .modify((child) => {
      if (!child.attachedChild) return
      child.attachedChild = {
        ...child.attachedChild,
        status: "closed",
        updatedAt: now,
      }
      child.updatedAt = now
    })
}

/**
 * Archive a session (conversation-list overhaul). Sets `archivedAt` so the
 * conversation-list model drops it from the active list; it remains visible in
 * the Archived view. `updatedAt` is intentionally left untouched so the row
 * keeps its real recency for the archived-view sort and on restore.
 */
export async function archiveSession(id: string, scope?: SessionPersistenceScope): Promise<void> {
  scope?.assertActive()
  const db = scope?.db ?? getDb()
  const now = Date.now()
  await db.transaction("rw", db.sessions, async () => {
    await assertSessionsWritable(db, [id], "metadata")
    scope?.assertActive()
    await db.sessions.update(id, { archivedAt: now })
    await closeOwnedAttachedDescendants(db, [id], now)
    scope?.assertActive()
  })
}

/**
 * Un-archive a session — clears `archivedAt` so it returns to the active list
 * in its original date bucket (and to Pinned if still pinned). Uses `modify`
 * to `delete` the field outright (passing `undefined` through `update()` would
 * leave it intact — see {@link clearSessionSdkLink}).
 */
export async function unarchiveSession(id: string, scope?: SessionPersistenceScope): Promise<void> {
  scope?.assertActive()
  const db = scope?.db ?? getDb()
  assertSessionWritable(await db.sessions.get(id), "metadata")
  scope?.assertActive()
  await db.sessions
    .where("id")
    .equals(id)
    .modify((s) => {
      if (s.archivedAt != null) stampOrganizationalWrite(s, Math.max(Date.now(), s.updatedAt + 1))
      delete s.archivedAt
    })
}

/** Archive many sessions in a single transaction. Missing ids are skipped. */
export async function bulkArchiveSessions(
  ids: readonly string[],
  scope?: SessionPersistenceScope,
  claim?: AutoArchiveClaim
): Promise<string[]> {
  scope?.assertActive()
  if (ids.length === 0) return []
  const now = Date.now()
  const db = scope?.db ?? getDb()
  const tables = claim
    ? [db.sessions, db.executionRuns, db.workSubmissions, db.hostStateChannels]
    : [db.sessions]
  return db.transaction("rw", tables, async () => {
    const roots = (await db.sessions.bulkGet([...new Set(ids)])).filter(
      (row): row is ChatSession => row !== undefined
    )
    let selected = roots
    if (claim) {
      claim.assertActive()
      const attachedRows: ChatSession[] = []
      await listOwnedAttachedDescendantIds(db, ids, { attachedRows })
      const eligible = new Set(
        selectAutoArchiveCandidates([...roots, ...attachedRows], await claim.selection())
      )
      selected = roots.filter((row) => {
        const observed = claim.versions.get(row.id)
        return (
          eligible.has(row.id) &&
          observed &&
          observed.createdAt === row.createdAt &&
          observed.updatedAt === row.updatedAt &&
          observed.lastMessageAt === row.lastMessageAt
        )
      })
    }
    if (!selected.length) return []
    const selectedIds = selected.map((row) => row.id)
    for (const row of selected) assertSessionWritable(row, "metadata")
    scope?.assertActive()
    claim?.assertActive()
    await db.sessions.where("id").anyOf(selectedIds).modify({ archivedAt: now })
    await closeOwnedAttachedDescendants(db, selectedIds, now)
    scope?.assertActive()
    claim?.assertActive()
    return selectedIds
  })
}

/**
 * Un-archive many sessions atomically — the symmetric counterpart to
 * {@link bulkArchiveSessions}. Like {@link unarchiveSession} it uses `modify`
 * to `delete` the non-indexed `archivedAt` field (an `update()` with
 * `undefined` would leave it intact). A single `anyOf` `modify` runs in one
 * implicit transaction, so a mid-batch failure can't leave the selection
 * half-restored. Missing ids are skipped.
 */
export async function bulkUnarchiveSessions(
  ids: readonly string[],
  scope?: SessionPersistenceScope
): Promise<void> {
  scope?.assertActive()
  if (ids.length === 0) return
  const db = scope?.db ?? getDb()
  await assertSessionsWritable(db, ids, "metadata")
  scope?.assertActive()
  await db.sessions
    .where("id")
    .anyOf(ids as string[])
    .modify((s) => {
      if (s.archivedAt != null) stampOrganizationalWrite(s, Math.max(Date.now(), s.updatedAt + 1))
      delete s.archivedAt
    })
}

/**
 * Move a session into a folder, or back to loose (`folderId = null`).
 *
 * Folder membership is organizational: the row keeps its place in the recency
 * order (see {@link stampOrganizationalWrite}) while `updatedAt` moves so the
 * change syncs. Re-filing a row into the folder it is already in writes
 * nothing. Clearing `folderId` deletes the property — which also drops the
 * row from the `folderId` index — rather than writing `undefined` (an
 * `update()` with `undefined` would leave it intact — see
 * {@link clearSessionSdkLink}). The handoff gate and the write share one
 * transaction, which joins the caller's when there is one.
 */
export async function assignSessionToFolder(
  sessionId: string,
  folderId: string | null
): Promise<void> {
  const db = getDb()
  const now = Date.now()
  await db.transaction("rw", db.sessions, async () => {
    const session = await db.sessions.get(sessionId)
    assertSessionWritable(session, "metadata")
    if (!session || (session.folderId ?? null) === folderId) return
    await db.sessions
      .where("id")
      .equals(sessionId)
      .modify((row) => {
        if (folderId === null) delete row.folderId
        else row.folderId = folderId
        stampOrganizationalWrite(row, now)
      })
  })
}

/**
 * Persist manual ordering of one ChannelList section (drag-reorder). `ids` are
 * the section's rows in their new order — the Pinned block, a date bucket, a
 * folder, or the flat "recent" list. Writes each id's array index into its
 * non-indexed `manualOrder`, tagged with `sectionKey`
 * (`conversationSectionKey` of the section the drag happened in) so the order
 * only applies inside that section — otherwise a rank set in one date bucket
 * would follow the session into every bucket it later migrates to. Ordering is
 * organizational: rows keep their recency position and sync like a folder
 * move (see {@link stampOrganizationalWrite}). Runs in one `rw` transaction so
 * a mid-batch failure rolls back atomically; missing ids are skipped.
 */
export async function setSessionOrder(ids: readonly string[], sectionKey: string): Promise<void> {
  await setSessionRanks(
    ids.map((id, manualOrder) => ({ id, manualOrder })),
    sectionKey
  )
}

/**
 * {@link setSessionOrder} with each row's rank given explicitly rather than
 * implied by its array position.
 *
 * For the case where only part of a section is written here: when a paired
 * client forwards most of a reorder to its Host (`session.order` intents) and
 * applies the rest locally, the local rows must keep the rank they had in the
 * full arrangement — renumbering the remainder from zero would collide with the
 * ranks the Host is writing. Same guarantees: one `rw` transaction, handoff
 * lock checked for every row before any write, missing ids skipped. A row whose
 * rank and section are already what is asked is not rewritten — a drag
 * renumbers the whole section, and re-stamping every untouched row would send
 * all of them over sync for a one-row move.
 */
export async function setSessionRanks(
  ranks: ReadonlyArray<{ id: string; manualOrder: number }>,
  sectionKey: string
): Promise<void> {
  if (ranks.length === 0) return
  const db = getDb()
  const now = Date.now()
  await db.transaction("rw", db.sessions, async () => {
    const rows = await db.sessions.bulkGet(ranks.map((rank) => rank.id))
    for (const row of rows) assertSessionWritable(row, "metadata")
    for (const [index, { id, manualOrder }] of ranks.entries()) {
      const row = rows[index]
      if (!row) continue
      if (row.manualOrder === manualOrder && row.manualOrderSection === sectionKey) continue
      await db.sessions
        .where("id")
        .equals(id)
        .modify((session) => {
          session.manualOrder = manualOrder
          session.manualOrderSection = sectionKey
          stampOrganizationalWrite(session, now)
        })
    }
  })
}

/**
 * Fork an existing chat session: creates a new ChatSession that inherits the
 * parent's character / team / per-session overrides, whose `engineSession`
 * forks the parent's sidecar conversation. The next send on the new session
 * tells the SDK to branch from that id (see `lib/claude/build-options.ts`).
 *
 * The inherited field list mirrors `buildChildRow` in
 * `lib/chat/branch-session.ts`, which is the reference for what constitutes a
 * session's configuration — a fork that runs on a different provider, account,
 * executor or tool filter than its parent is not a fork of that conversation.
 *
 * Throws when the parent has no sidecar conversation yet (the SDK has nothing
 * to fork from until at least one turn has completed).
 */
export async function forkSessionFromParent(parentId: string): Promise<ChatSession> {
  const parent = await getDb().sessions.get(parentId)
  if (!parent) throw new Error(`Session ${parentId} not found`)
  assertSessionWritable(parent, "branch")
  const engineSession = sidecarForkOf(parent.engineSession)
  if (!engineSession) {
    throw new Error("Cannot fork: the session hasn't started a SDK conversation yet")
  }
  const executionContext = inheritableExecutionContext(parent)
  return createSession({
    title: `${parent.title} (fork)`,
    programmaticCreator:
      parent.programmaticCreator ??
      (parent.platformBinding ||
      parent.collaboration ||
      ["Plugin Agent", "Plugin Agent Session"].includes(parent.title)
        ? "nonlocal-fork"
        : undefined),
    agentTurnOwner: parent.agentTurnOwner,
    origin: parent.origin,
    integrationBinding: parent.integrationBinding,
    // Load-bearing, and it was missing: `listScopedSessions` reads through the
    // `[projectId+updatedAt]` index, so a fork stamped with the UI-active
    // workspace instead of the parent's is filed under the wrong conversation
    // list. Same rule as `buildChildRow` — lineage follows the parent, not the
    // pointer.
    projectId: parent.projectId,
    kind: parent.kind,
    characterId: parent.characterId,
    teamId: parent.teamId,
    // A fork continues the same conversation, so it continues to run on the
    // same executor — the identity trio moves together (see `buildChildRow`).
    squadId: parent.squadId,
    disabledSkillIds: parent.disabledSkillIds,
    model: parent.model,
    providerOverride: parent.providerOverride,
    externalAgentModels: parent.externalAgentModels,
    accountId: parent.accountId,
    systemPrompt: parent.systemPrompt,
    activePresetId: parent.activePresetId,
    workingDir: parent.workingDir,
    hostBinding: parent.hostBinding,
    // A fork of a conversation in a remote folder works in that folder too.
    ...(executionContext ? { executionContext } : {}),
    permissionMode: parent.permissionMode,
    messageDisplayOverride: parent.messageDisplayOverride,
    bareMode: parent.bareMode,
    debugMode: parent.debugMode,
    briefMode: parent.briefMode,
    outputStyle: parent.outputStyle,
    customOutputStyle: parent.customOutputStyle,
    sandboxEnabled: parent.sandboxEnabled,
    computerUseTarget: parent.computerUseTarget,
    maxThinkingTokens: parent.maxThinkingTokens,
    toolFilter: parent.toolFilter,
    // `createSession` only stamps the app-wide default tier when BOTH halves
    // are absent, and its own note says branch/fork/import carry their
    // source's tier. Fork never did — this comment sat here for two rounds
    // above the line it was written for, which is why the column kept leaking.
    sandboxTier: parent.sandboxTier,
    sandboxTierFollowsDefault: parent.sandboxTierFollowsDefault,
    effort: parent.effort,
    thinkingLevel: parent.thinkingLevel,
    runtimeRef: parent.runtimeRef,
    composition: inheritableComposition(parent.composition),
    engineMode: parent.engineMode,
    engineSession,
  })
}

/**
 * Branches derived from `parentId`, newest first.
 *
 * The reverse of `ChatSession.parentSessionId`, which the v81 index exists for
 * and which nothing queried until now: lineage was visible only from a child
 * looking up. A parent had no idea it had been branched, so a conversation you
 * had explored three ways looked identical to one you had never touched.
 */
export async function listSessionBranches(parentId: string): Promise<ChatSession[]> {
  const rows = await getDb().sessions.where("parentSessionId").equals(parentId).toArray()
  return rows.sort((a, b) => b.createdAt - a.createdAt)
}

/** How many branches were taken at `messageId` within `parentId`. */
export async function countBranchesAtMessage(parentId: string, messageId: string): Promise<number> {
  const rows = await listSessionBranches(parentId)
  return rows.filter((s) => s.branchedFromMessageId === messageId).length
}

export async function deleteSession(id: string, scope?: SessionPersistenceScope): Promise<void> {
  await bulkDeleteSessions([id], scope)
}

type SessionArtifactStore = typeof import("@/stores/artifact/artifact-store").useArtifactStore

async function loadSessionArtifactStore(): Promise<SessionArtifactStore | undefined> {
  try {
    return (await import("@/stores/artifact/artifact-store")).useArtifactStore
  } catch {
    // Store module absent in SSR/minimal test runtimes — non-fatal.
    return undefined
  }
}

async function deleteSessionArtifacts(
  db: ReturnType<typeof getDb>,
  sessionIds: string[],
  scope?: SessionPersistenceScope
): Promise<Map<string, KeptSessionSources>> {
  const kept = await listKeptSourceIdsForSessions(db, sessionIds)
  const sources = new Map<string, string>()
  await db.artifacts
    .where("sessionId")
    .anyOf(sessionIds)
    .eachKey((key, cursor) => {
      sources.set(cursor.primaryKey, key as string)
    })
  // Pending first writes need a keep decision too. Only the index can authorize a durable delete.
  const durable = new Set(sources.keys())
  for (const [id, { sessionId }] of Object.entries(loadedArtifactSources())) {
    if (kept.has(sessionId) && !durable.has(id)) sources.set(id, sessionId)
  }
  if (!sources.size) return kept
  const ids = [...sources.keys()]
  const files = await db.libraryItems.bulkGet(ids.map((id) => libraryItemKey("artifact", id)))
  const installed = await installedArtifactSources(db, ids)
  const removed: string[] = []
  ids.forEach((id, i) => {
    const sessionId = sources.get(id)!
    const file = files[i]
    if (
      (file && isLibraryItemKept(file)) ||
      installed.has(id) ||
      (scope?.allowsCleanupRow && !scope.allowsCleanupRow("artifacts", { id, sessionId }))
    ) {
      kept.get(sessionId)!.artifactIds.add(id)
    } else if (durable.has(id)) removed.push(id)
  })
  await deleteArtifactSourcesInTransaction(db, removed)
  return kept
}

function purgeSessionStoreBuckets(
  store: SessionArtifactStore | undefined,
  sessionId: string,
  keep: KeptSessionSources
): void {
  try {
    store?.getState().clearSessionData(sessionId, keep)
  } catch (error) {
    loggers.store.warn("session artifact cleanup failed", {
      sessionId,
      error: String(error),
    })
  }
}

/**
 * Tear down scheduler tasks after their loop rows were removed atomically
 * with the session subtree. Scheduler IPC cannot participate in the Dexie
 * transaction, so this final external cleanup is best-effort. The dynamic
 * import avoids a module cycle (scheduler executors import this module).
 */
async function cleanupScheduledLoopTasks(
  taskIds: readonly string[],
  scope?: SessionPersistenceScope
): Promise<void> {
  if (taskIds.length === 0) return
  try {
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    for (const taskId of taskIds) {
      scope?.assertActive()
      await getTaskScheduler()
        .deleteTask(taskId)
        .catch(() => {})
    }
  } catch {
    // Best-effort cleanup.
  }
}

async function releaseSandboxSessionWithRetry(
  sessionId: string,
  scope?: SessionPersistenceScope
): Promise<void> {
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      scope?.assertActive()
      await runSessionReleaseHooks(sessionId)
      return
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

/**
 * Move every thread whose lane is the local agent `agentId` onto `fallback`,
 * for an agent that was deleted or disabled. Returns the ids it moved. The
 * thread's `updatedAt` is kept: nothing the person did happened in it.
 */
export async function releaseSessionsFromExternalAgent(
  agentId: string,
  fallback: NonNullable<ChatSession["runtimeRef"]>
): Promise<string[]> {
  return withDbReopenRetry(async () => {
    const db = getDb()
    return db.transaction("rw", db.sessions, async () => {
      const pinned = db.sessions.filter(
        (row) => row.runtimeRef?.kind === "external" && row.runtimeRef.agentId === agentId
      )
      const ids = (await pinned.primaryKeys()) as string[]
      if (ids.length > 0) await pinned.modify({ runtimeRef: fallback })
      return ids
    })
  })
}

/**
 * Remove external gateway history while its durable session links are still
 * available: the current one and every retained one a switch back could
 * resume.
 */
export async function cleanupManagedExternalAgentSessions(
  rows: readonly (Pick<ChatSession, "engineSession"> | undefined)[],
  scope?: SessionPersistenceScope
): Promise<void> {
  const links = new Map<string, EngineSessionLink>()
  for (const row of rows) {
    for (const link of managedGatewayLinksOf(row?.engineSession))
      links.set(`${link.agentId}:${link.nativeId}`, link)
  }
  if (links.size === 0) return
  const { getExternalAgentManager } = await import("@/lib/ai/agent/external/manager")
  for (const link of links.values()) {
    scope?.assertActive()
    await getExternalAgentManager().deleteSession(link.agentId, link.nativeId)
  }
}

/** Which of the requested sessions may still go. Both are asked twice: before
 *  external cleanup, and again in the write transaction. */
export type SessionDeletionOptions =
  | { onlyOrphanedSessionAsides: true }
  | {
      /** The ids to delete. May read only this deletion's tables, on `scope.db`. */
      select(ids: string[]): Promise<string[]>
    }

async function eligibleDeletionIds(
  db: ReturnType<typeof getDb>,
  ids: readonly string[],
  options?: SessionDeletionOptions
): Promise<string[]> {
  const rows = await db.sessions.bulkGet([...ids])
  const existing = rows.flatMap((row) => (row ? [row.id] : []))
  if (!options) return existing
  if ("select" in options) return options.select(existing)
  const asides = rows.filter(
    (row): row is ChatSession & { surfaceBinding: { kind: "session"; sessionId: string } } =>
      row?.kind === "resource-workbench" && row.surfaceBinding?.kind === "session"
  )
  const parentIds = asides.map((row) => row.surfaceBinding.sessionId)
  const parents = await db.sessions.bulkGet(parentIds)
  return asides.flatMap((row, index) => (parents[index] ? [] : [row.id]))
}

/**
 * Delete sessions and owned descendants through the shared transactional cascade.
 * With an option it also returns the number actually deleted; ordinary callers
 * retain the existing void result and unconditional deletion behavior.
 */
export function bulkDeleteSessions(
  ids: readonly string[],
  scope?: SessionPersistenceScope
): Promise<void>
export function bulkDeleteSessions(
  ids: readonly string[],
  scope: SessionPersistenceScope | undefined,
  options: SessionDeletionOptions
): Promise<number>
export async function bulkDeleteSessions(
  ids: readonly string[],
  scope?: SessionPersistenceScope,
  options?: SessionDeletionOptions
): Promise<void | number> {
  const deletion = await prepareBulkDeleteSessions(ids, scope, options)
  if (!deletion) return options ? 0 : undefined
  try {
    // Dexie must see an async callback to track the cascade's native awaits.
    await deletion.db.transaction("rw", deletion.tables, async (transaction) =>
      deletion.deleteInsideTransaction(transaction)
    )
  } catch (error) {
    await deletion.finish(false)
    throw error
  }
  await deletion.finish(true)
  if (options) return deletion.deletedCount
}

/**
 * Prepare external releases and deletion intents before opening a transaction.
 * The caller includes `tables` in its own transaction, runs the cascade there,
 * then calls `finish` after commit or rollback to release the preparation lock.
 */
export async function prepareBulkDeleteSessions(
  ids: readonly string[],
  providedScope?: SessionPersistenceScope,
  options?: SessionDeletionOptions
) {
  const active = captureDatabaseScope()
  const scope: SessionPersistenceScope = providedScope ?? {
    db: getDb(),
    assertActive: active.assertActive,
  }
  scope.assertActive()
  if (ids.length === 0) return null
  const { db } = scope
  const ownsRuntime = () => active.databaseName === db.name && active.isActive()
  const requestedIds = options
    ? await eligibleDeletionIds(db, [...new Set(ids)], options)
    : [...new Set(ids)]
  if (requestedIds.length === 0) return null
  // Native task state is outside Dexie. Stop/revoke/delete it before dropping
  // the durable link, so a host failure leaves a retryable conversation row.
  const cleanupIds = [
    ...new Set([
      ...requestedIds,
      ...(await listOwnedAttachedDescendantIds(db, requestedIds, { includeSideChats: true })),
    ]),
  ]
  scope.assertActive()
  await assertSessionsWritable(db, cleanupIds, "delete")
  scope.assertActive()
  const cleanupRows = await db.sessions.bulkGet(cleanupIds)
  scope.assertActive()
  if (scope.assertSessionsDeletable) await scope.assertSessionsDeletable(cleanupIds)
  // Desktop-source rows retain their external links in the deletion journal.
  // Native evidence and tasks must survive a rejected or rolled-back Dexie delete.
  await cleanupManagedExternalAgentSessions(
    cleanupRows.filter((row) => !row?.deliverySourceHosts?.length),
    scope
  )
  scope.assertActive()
  // Desktop folder deletion only moves files into .trash; there is no trash
  // purge operation. Permanent conversation deletion is the subject's final
  // release boundary, including sessions converted into projects. Release
  // before dropping the row so a host failure remains retryable.
  if (isTauri()) {
    const [{ releaseSubjectPortLeases }, { runWorkspaceUserAction }] = await Promise.all([
      import("@/lib/task-workspace/client"),
      import("@/lib/task-workspace/user-action"),
    ])
    for (const row of cleanupRows) {
      if (!row) continue
      scope.assertActive()
      if (scope.assertSessionsDeletable) await scope.assertSessionsDeletable([row.id])
      await runWorkspaceUserAction("task_workspace_port_lease_subject_release", () => {
        scope.assertActive()
        return releaseSubjectPortLeases({ kind: "desktop-session", key: row.id })
      })
    }
    scope.assertActive()
  }
  const { prepareManagedDesktopSessionDeletion, deleteManagedDesktopRunProjections } =
    await import("@/lib/automation/managed-desktop-result-deletion")
  const desktopDeletion = await prepareManagedDesktopSessionDeletion(db, cleanupRows, () =>
    scope.assertActive()
  )
  let deletedIds: string[] = []
  let affectedClaims: string[] = []
  let keptSources: Map<string, KeptSessionSources>
  let scheduledTaskIds: string[] = []
  const orphanCandidates = new Set<string>()
  const sessionAssetOrphans = new Set<string>()
  const tables = [
    db.sessions,
    db.messages,
    db.sharedRunJournals,
    db.messageMediaRefs,
    db.messageMedia,
    db.sessionState,
    db.chatDrafts,
    db.chatInputHistory,
    db.chatTurnSummaries,
    db.chatTranscriptIndexState,
    db.sessionPeerMessages,
    db.chatGoals,
    db.chatGoalEvents,
    db.agentPlans,
    db.agentPlanEvents,
    db.loops,
    db.loopEvents,
    db.syncTombstones,
    db.mediaGenerationJobs,
    db.libraryItems,
    ...artifactSourceTables(db, "purge"),
    ...sessionMemoryDeletionTables(db),
    db.managedDesktopDeletionOutbox,
    db.executionRuns,
    db.executionRunEvents,
    db.executionRunBindings,
    db.executionRunInterrupts,
    db.runResultSummaries,
    db.notificationProjectionWork,
    ...searchProjectionStores(db),
    ...(scope.assertSessionsDeletable ? [db.hostStateChannels] : []),
  ]
  return {
    db,
    tables,
    get deletedCount() {
      return deletedIds.length
    },
    async deleteInsideTransaction(transaction: Transaction): Promise<void> {
      if (
        transaction !== Dexie.currentTransaction ||
        transaction.db !== db ||
        transaction.mode !== "readwrite" ||
        tables.some((table) => !transaction.storeNames.includes(table.name))
      )
        throw new Error("session_deletion_transaction_scope_mismatch")
      scope.assertActive()
      const at = Date.now()
      deletedIds = await eligibleDeletionIds(db, requestedIds, options)
      if (deletedIds.length === 0) return
      const attachedDescendants = await listOwnedAttachedDescendantIds(db, deletedIds, {
        includeSideChats: true,
      })
      deletedIds = [...new Set([...deletedIds, ...attachedDescendants])]
      await assertSessionsWritable(db, deletedIds, "delete")
      if (scope.assertSessionsDeletable) await scope.assertSessionsDeletable(deletedIds)
      await desktopDeletion.commitInsideTransaction(deletedIds)
      await deleteManagedDesktopRunProjections(db, deletedIds)
      const doomedIds = new Set(deletedIds)
      await tombstoneAgentTurnOperations(doomedIds, db)
      const doomedRows = await db.sessions.where("id").anyOf(deletedIds).toArray()
      const doomedById = new Map(doomedRows.map((row) => [row.id, row]))

      // Paired clients learn what is gone from these records alone, each
      // written before its rows are deleted. Goals are mirrored on their own
      // (`goals`): without records of their own they outlive the conversation.
      const goalIds = (await db.chatGoals
        .where("sessionId")
        .anyOf(deletedIds)
        .primaryKeys()) as string[]
      const messageIds = (await db.messages
        .where("sessionId")
        .anyOf(deletedIds)
        .primaryKeys()) as string[]
      await recordTombstones("sessions", deletedIds, at, undefined, db)
      await recordTombstones("messages", messageIds, at, undefined, db)
      await recordTombstones("sessionState", deletedIds, at, undefined, db)
      await recordTombstones("goals", goalIds, at, undefined, db)
      scope.assertActive()
      if (goalIds.length > 0) {
        await db.chatGoalEvents.where("goalId").anyOf(goalIds).delete()
        await db.chatGoals.bulkDelete(goalIds)
      }
      await deletePlansForSessionsInTransaction(db, deletedIds, at)

      const loopRows = await db.loops.where("sessionId").anyOf(deletedIds).toArray()
      const loopIds = loopRows.map((row) => row.id)
      scheduledTaskIds = loopRows.flatMap((row) =>
        row.scheduledTaskId ? [row.scheduledTaskId] : []
      )
      if (loopIds.length > 0) {
        await db.loopEvents.where("loopId").anyOf(loopIds).delete()
        await db.loops.bulkDelete(loopIds)
      }

      const survivingParentOf = (sessionId: string): string | undefined => {
        let parentId = doomedById.get(sessionId)?.parentSessionId
        const visited = new Set<string>()
        while (parentId && doomedIds.has(parentId) && !visited.has(parentId)) {
          visited.add(parentId)
          parentId = doomedById.get(parentId)?.parentSessionId
        }
        return parentId
      }

      // Preserve ordinary branches while attached children remain owned by
      // the deletion set. A surviving branch is connected to the nearest
      // surviving ancestor, matching the single-delete contract.
      for (const id of deletedIds) {
        const childIds = (await db.sessions
          .where("parentSessionId")
          .equals(id)
          .primaryKeys()) as string[]
        const fallbackParentId = survivingParentOf(id)
        for (const childId of childIds) {
          if (!doomedIds.has(childId)) {
            await db.sessions.update(childId, { parentSessionId: fallbackParentId })
          }
        }
      }

      keptSources = await deleteSessionArtifacts(db, deletedIds, scope)
      // A generated video kept in Files keeps what its job recorded; read
      // before the refs and jobs below go.
      await preserveGeneratedVideoRecords(db, deletedIds)
      const mediaRefs = await db.messageMediaRefs.where("sessionId").anyOf(deletedIds).toArray()
      for (const ref of mediaRefs) {
        if (ref.sessionAsset) sessionAssetOrphans.add(ref.hash)
        else orphanCandidates.add(ref.hash)
      }
      await db.messageMediaRefs.where("sessionId").anyOf(deletedIds).delete()
      for (const hash of sessionAssetOrphans) {
        if (!(await db.messageMediaRefs.where("hash").equals(hash).count()))
          await db.messageMedia.delete(hash)
      }
      await db.sessionState.bulkDelete(deletedIds)
      await db.chatDrafts.bulkDelete(deletedIds)
      await db.chatInputHistory.where("sessionId").anyOf(deletedIds).delete()
      await db.chatTurnSummaries.where("sessionId").anyOf(deletedIds).delete()
      await db.chatTranscriptIndexState.bulkDelete(deletedIds)
      // The conversation's usage rows stay (ids and numbers, no content): the
      // money was spent, so the day's, month's and workspace's budgets keep
      // counting it until the usage retention window drops the rows. Deleting
      // them took the spend out of the project budget but not the global
      // rollup, and a rebuild then took it out of that too.
      await db.messages.where("sessionId").anyOf(deletedIds).delete()
      affectedClaims = await revokeSessionMemoryInTransaction(deletedIds, scope, at)
      await db.sessions.bulkDelete(deletedIds)
      await removeSessionProjections(db, deletedIds)
      await db.sessionPeerMessages
        .filter(
          (row) =>
            (doomedIds.has(row.senderSessionId) || doomedIds.has(row.receiverSessionId)) &&
            (scope.allowsCleanupRow?.("sessionPeerMessages", row) ?? true)
        )
        .delete()
      // Video jobs a conversation started (ADR-0205); their video is one of
      // the session assets released above.
      await db.mediaGenerationJobs.where("sessionId").anyOf(deletedIds).delete()
      scope.assertActive()
    },
    async finish(committed: boolean): Promise<void> {
      if (!committed) {
        await desktopDeletion.finish(false).catch(() => undefined)
        return
      }
      // A failed external acknowledgment cannot roll a committed conversation back.
      clearTemporarySessionAssets(options ? deletedIds : cleanupIds, { db })
      if (ownsRuntime()) {
        for (const sessionId of deletedIds)
          publishChatLifecycleEvent(
            { type: "session-deleted", sessionId },
            Dexie.currentTransaction
          )
      }
      await desktopDeletion.finish(true).catch(() => undefined)
      if (orphanCandidates.size > 0) {
        try {
          // Shared media survives the indexed reference re-check; recent uploads
          // retain the collector's grace period. A failed GC cannot undo a delete.
          await collectUnreferencedMessageMedia(orphanCandidates, { db })
        } catch (error) {
          loggers.store.warn("session media cleanup failed", {
            sessionIds: deletedIds,
            error: String(error),
          })
        }
      }
      if (ownsRuntime()) await finishMemoryRevocation(affectedClaims, scope)
      if (!ownsRuntime()) return
      scope.assertActive()
      await cleanupScheduledLoopTasks(scheduledTaskIds, scope)
      scope.assertActive()
      const artifactStore = await loadSessionArtifactStore()
      scope.assertActive()
      const sandboxReleaseErrors: unknown[] = []
      for (const id of deletedIds) {
        try {
          await releaseSandboxSessionWithRetry(id, scope)
        } catch (error) {
          sandboxReleaseErrors.push(error)
        }
        scope.assertActive()
        invalidatePersistSnapshot(id)
        markSessionRemoved(id)
        try {
          // Cancel composer debounce timers after commit so they cannot restore
          // the draft row removed above. Do not enqueue a remote draft write.
          await clearDraft(id, { hostAlreadyCleared: true })
        } catch (error) {
          loggers.store.warn("session draft cleanup failed", {
            sessionId: id,
            error: String(error),
          })
        }
        scope.assertActive()
        purgeSessionStoreBuckets(artifactStore, id, keptSources.get(id)!)
      }
      if (sandboxReleaseErrors.length > 0) {
        // The transaction already committed — the sessions ARE deleted. Rejecting
        // here would report a completed deletion as failed and let an optimistic
        // caller roll rows back into a list they no longer exist in. A provider
        // resource that outlived its session is a cleanup problem, not a delete
        // failure, and the runtime retries the release on the next bind.
        loggers.store.warn("sandbox runtime release failed after session delete", {
          sessionIds: deletedIds,
          errors: sandboxReleaseErrors.map((error) => String(error)),
        })
      }
    },
  }
}

export async function touchSession(id: string): Promise<void> {
  assertSessionWritable(await getDb().sessions.get(id), "continue-run")
  await getDb().sessions.update(id, { updatedAt: Date.now() })
}

/**
 * Record the conversation a sidecar rail opened, so the next turn on that rail
 * resumes it after a sidecar restart or app reload. Completes a pending fork.
 * No-op when the row is missing or already points at it; we don't bump
 * `updatedAt` because this isn't user-visible state.
 */
export async function recordSidecarConversation(
  id: string,
  engine: SidecarEngine,
  nativeId: string,
  options: {
    storage?: EngineSessionStorage
    /** It began on an empty thread or as a rewind's cut (`EngineSession.rewindable`). */
    rewindable?: boolean
  } = {}
): Promise<void> {
  const { rewindable, ...pointer } = options
  await updateEngineSession(
    id,
    (current) => {
      const next =
        current?.engine === engine &&
        current.nativeId === nativeId &&
        !current.forkFrom &&
        (!pointer.storage || sameStorage(current.storage, pointer.storage))
          ? current
          : withSidecarConversation(current, engine, nativeId, {
              ...pointer,
              isGatewayLink: isGatewaySessionLink,
            })
      return rewindable ? withRewindableConversation(next, nativeId) : next
    },
    { guard: "continue-run", touch: false }
  )
}

function sameStorage(
  a: EngineSessionStorage | undefined,
  b: EngineSessionStorage | undefined
): boolean {
  return a?.backend === b?.backend && (a?.workspace ?? null) === (b?.workspace ?? null)
}

/**
 * Move a row's engine pointer in one transaction: read it, build the next
 * value with `lib/chat/engine-session.ts`, store it whole. Returning the same
 * object is a no-op. Writers that change different parts of the pointer (a
 * captured id and a transcript invalidation) never lose each other's change.
 */
export async function updateEngineSession(
  id: string,
  next: (current: EngineSession | undefined, row: ChatSession) => EngineSession | undefined,
  options: {
    /** The write the guard checks (`metadata` by default); `false` for engine bookkeeping that ran no write. */
    guard?: SessionWriteOperation | false
    touch?: boolean
    scope?: SessionPersistenceScope
  } = {}
): Promise<EngineSession | undefined> {
  return await withDbReopenRetry(async () => {
    const db = options.scope?.db ?? getDb()
    let result: EngineSession | undefined
    let previous: ChatSession | undefined
    let current: ChatSession | undefined
    await db.transaction("rw", db.sessions, async () => {
      const row = await db.sessions.get(id)
      if (!row) return
      const value = next(row.engineSession, row)
      result = value
      if (value === row.engineSession) return
      if (options.guard !== false) assertSessionWritable(row, options.guard ?? "metadata")
      previous = row
      await db.sessions
        .where("id")
        .equals(id)
        .modify((s) => {
          if (value) s.engineSession = value
          else delete s.engineSession
          if (options.touch !== false) s.updatedAt = Date.now()
        })
      current = { ...row, engineSession: value }
    })
    if (previous && current && options.touch !== false)
      publishChatLifecycleEvent(
        { type: "session-updated", previous, current },
        Dexie.currentTransaction
      )
    return result
  })
}
