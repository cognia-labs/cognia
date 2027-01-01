/**
 * Desktop-side counterpart of the Rust `companion::sync_bridge`.
 *
 * On every Tauri-only boot, this module subscribes to the
 * `companion://sync-pull-request` event the Rust HTTP handler emits when
 * the phone calls `_rpc/sync_pull`. For each request we run the
 * appropriate Dexie query, build a [`SyncDelta`], and ship it back via
 * the `companion_sync_pull_response` Tauri command.
 *
 * The phone never talks directly to Dexie — it asks Rust, Rust asks the
 * desktop WebView, the WebView reads Dexie, and the same string of
 * primitives carries the answer all the way back.
 */

"use client"

import {
  preparePairedHistory,
  projectPersonalSessionHistories,
} from "@/lib/execution/personal-visibility"
import type {
  AppSettings,
  Skill,
  StoredMessage,
  ChatSession,
  Character,
  SessionFolder,
} from "@cognia/agent-config-types"
import { CROSS_PLATFORM_SETTING_KEYS } from "@cognia/agent-config-types/settings-sync"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import type { TerminalHistoryRow } from "@/lib/db/terminal-history"
import { environmentOutline } from "@/lib/db/project-environments"
import { sessionStateSyncWatermark } from "@/lib/db/session-state"
import type {
  ConnectorHeartbeatRow,
  OutboundJobRow,
  PlatformIdentityRow,
} from "@/lib/db/connector-types"
import type { ConnectorCallbackBindingRow } from "@cognia/plugin-contract/types/connectors/interaction"
import type { ExecutionRunBinding } from "@cognia/plugin-contract/types/execution/run"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"
import type { OutboundRequest } from "@cognia/plugin-contract/types/connectors/outbound"
import type { BotEventDeliveryRow, BotInstallationRow } from "@/lib/db/bot-types"
import type { SessionUsageRow } from "@/lib/db/session-usage"
import { activeDatabaseName, getDb } from "@/lib/db/schema"
import { resolveTurnServerCredentials } from "@/lib/credentials/turn-credentials"
import { getProvisionedTurnSnapshot } from "@/lib/signaling/provisioned-turn-state"
import { useAccountStore } from "@/stores/account/account-store"
import { listen } from "@tauri-apps/api/event"
import { createSharedInstall, type SharedInstallOptions } from "@/lib/tauri/shared-install"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import { invoke } from "@tauri-apps/api/core"
import Dexie from "dexie"

import { SYNC_REVISION_CLOCK_OF } from "@/lib/db/message-sync-revision"
import { readTombstonesFrom } from "@/lib/db/tombstones"
import { SYNC_TABLE_SOURCES } from "@/lib/data-governance/table-catalog"
import { sha256String } from "@/lib/utils/hash"
import {
  PAGED_SYNC_TABLES,
  REVISION_CURSOR_SYNC_TABLES,
  type SyncDelta,
  type SyncableTable,
} from "./types"
import {
  cutWirePage,
  DELTA_PAGE_ROWS,
  excludeLiveIds,
  readTableDelta,
  readTableSnapshot,
  rowsWithinBytes,
  type TableDeltaReader,
  type UpdatedAtRow,
} from "./delta"
import { portableExecutionContext } from "@/lib/task-workspace/session-execution-context"
import { isExternalAgentProviderId } from "@/lib/ai/agent/external/session/session-models"
import { serveModuleSyncTable } from "./module-handlers"
import { projectGoalEventForSync } from "./handlers/goals"
import type { GoalEvent } from "@cognia/plugin-contract/types/goal"

/** Page size for paged tables (messages). One round-trip pulls at most this many rows. */
const MESSAGES_PAGE_SIZE = 500
export { REVISION_CURSOR_SYNC_TABLES } from "./types"
const REVISION_PAGE_SIZE = 500
interface SyncPullRequestEvent {
  pairedReader?: unknown
  callerDeviceId?: string
  request_id: string
  table: SyncableTable | string
  since: number
  account_id?: string
  content_protocol_version?: number
  cursor?: string
}

const REQUEST_EVENT = "companion://sync-pull-request"
const RESPONSE_COMMAND = "companion_sync_pull_response"

/** Tiny Tauri shape so the file types-check in pure-web tests too. */
interface TauriBridge {
  listen<T>(event: string, handler: (e: { payload: T }) => void): Promise<() => void>
  invoke(name: string, args: Record<string, unknown>): Promise<unknown>
}

export interface InstallOptions extends SharedInstallOptions {
  /** Trusted isolated person-brain profile, independent of paired device roles. */
  partition?: boolean
  /** Inject a Tauri bridge for tests; defaults to the dynamic real one. */
  bridge?: TauriBridge
}

/**
 * Answer the Host's sync pulls. Shared by every caller and released by the last one
 * ({@link createSharedInstall}), so a StrictMode remount keeps it.
 */
export const installDesktopSyncSource = createSharedInstall<InstallOptions>(async (opts) => {
  let bridge: TauriBridge
  if (opts.bridge) {
    bridge = opts.bridge
  } else {
    try {
      bridge = { listen, invoke }
    } catch {
      return null
    }
  }

  const unlisten = await bridge.listen<SyncPullRequestEvent>(REQUEST_EVENT, (event) => {
    void respondToSyncRequest(
      opts.partition ? { ...event.payload, pairedReader: "owner" } : event.payload,
      bridge
    )
  })

  return () => {
    safeUnlisten(unlisten)
  }
})

async function respondToSyncRequest(
  request: SyncPullRequestEvent,
  bridge: TauriBridge
): Promise<void> {
  const { request_id, table, since } = request
  try {
    assertRequestAccountMatchesActiveAccount(request)
    const database = activeDatabaseName()
    const delta = await readDexieDelta(
      table,
      since,
      request.content_protocol_version,
      undefined,
      request.cursor,
      request.pairedReader,
      typeof request.callerDeviceId === "string" ? request.callerDeviceId : undefined
    )
    // The account, or the database under it, may have switched while the
    // delta was read: a delta that may hold another account's rows is never
    // answered as this one's.
    assertRequestAccountMatchesActiveAccount(request)
    if (activeDatabaseName() !== database) {
      throw new Error("sync pull rejected: account switched during the read")
    }
    await bridge.invoke(RESPONSE_COMMAND, { requestId: request_id, delta, error: null })
  } catch (err: unknown) {
    await bridge.invoke(RESPONSE_COMMAND, {
      requestId: request_id,
      delta: null,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

function assertRequestAccountMatchesActiveAccount(request: SyncPullRequestEvent): void {
  const activeAccountId = useAccountStore.getState().unlockedAccountId
  if (!activeAccountId) {
    throw new Error("sync pull rejected: no unlocked local account")
  }
  if (!request.account_id) {
    throw new Error("sync pull rejected: missing local account id")
  }
  if (request.account_id !== activeAccountId) {
    throw new Error("sync pull rejected: account mismatch")
  }
}

/** Exposed for tests — production callers use the listener installed above. */
export async function readDexieDelta(
  table: SyncableTable | string,
  since: number,
  contentProtocolVersion?: number,
  /** Dependencies a module's reader takes by name (`SyncServeContext.deps`); tests inject them. */
  serveDeps: Readonly<Record<string, unknown>> = {},
  cursor?: string,
  pairedReader?: unknown,
  callerDeviceId?: string
): Promise<SyncDelta<unknown>> {
  if (table === "memories" && contentProtocolVersion !== 1) {
    throw new Error("upgrade_required: retrieval content protocol v1 is required")
  }
  if (cursor !== undefined && PAGED_SYNC_TABLES.includes(table as SyncableTable)) {
    return readCursorDelta(table as SyncableTable, since, cursor, pairedReader)
  }
  // A table a module owns the sync of may read its rows through the module's
  // own projection (ADR-0250 §14 `syncHandlers`).
  const contributed = await serveModuleSyncTable(table as SyncableTable, since, {
    contentProtocolVersion,
    pairedReader,
    callerDeviceId,
    cursor,
    deps: serveDeps,
  })
  if (contributed) return contributed
  if (cursor !== undefined) throw new Error("unsupported sync cursor table")
  switch (table) {
    case "characters":
      return readCharactersDelta(since)
    case "skills":
      return readSkillsDelta(since)
    case "sessions":
      return readSessionsDelta(since, pairedReader)
    case "messages":
      return readMessagesDelta(since, pairedReader)
    case "workflowRuns":
      return readWorkflowRunsDelta(since)
    case "twinProfile":
      return readTwinProfileDelta(since)
    case "plugins":
      return readPluginsDelta(since)
    case "pluginCogsetState":
      return readPluginCogsetStateDelta(since)
    case "terminalHistory":
      return readTerminalHistoryDelta(since)
    case "settings":
      return readSettingsDelta(since)
    case "sessionState":
      return readSessionStateDelta(since)
    case "twinDrafts":
      return readTwinDraftsDelta(since)
    case "projects":
      return readProjectsDelta(since)
    case "projectEnvironments":
      return readProjectEnvironmentsDelta(since, pairedReader)
    case "issueEvents":
      return readIssueEventsDelta(since)
    case "goalEvents":
      return readGoalEventsDelta(since)
    case "chatTemplates":
      return readChatTemplatesDelta(since)
    case "templatePackages":
      return readTemplatePackagesDelta(since)
    case "outboundQueue":
      return readOutboundQueueDelta(since)
    case "botInstallations":
      return readBotInstallationsDelta(since)
    case "botEventDeliveries":
      return readBotEventDeliveriesDelta(since)
    case "connectorHeartbeats":
      return readConnectorHeartbeatsDelta(since)
    case "platformIdentities":
      return readPlatformIdentitiesDelta(since)
    case "connectorCallbackBindings":
      return readConnectorCallbackBindingsDelta(since)
    case "executionRunBindings":
      return readExecutionRunBindingsDelta(since)
    case "sessionFolders":
      return readSessionFoldersDelta(since)
    case "sessionUsage":
      return readSessionUsageDelta(since)
    case "executionRuns":
      // Event rows stay device-local because they can carry private detail;
      // `latestSnapshot` is the remote-safe summary Agent Runs reads.
      return readUpdatedDelta(table, since, { pageRows: RUN_PAGE_SIZE })
    // Not paged. A desktop from before `readHostTable` takes an adapter missing
    // from its one response as gone from the Host, and would leave it running
    // on both. A client reconciles `goals` and `plans` against a full snapshot.
    // The rest is what a person or a plugin set up, not a record that grows.
    case "templateDefinitions":
    case "templateInstances":
    case "agentTeammates":
    case "twins":
    case "issueProjects":
    case "labels":
    case "issueCycles":
    case "pluginCogsets":
    case "adapterInstances":
    case "botDefinitions":
    case "workflowDeployments":
    case "workflowFolders":
    case "goals":
    case "plans":
      return readUpdatedDelta(table, since)
    // `connectorDrafts` cross whole, segments included: a thin client renders
    // and edits a draft before approving it (ADR-0131).
    case "workflows":
    case "agentTeams":
    case "agentTeamTasks":
    case "mcpServers":
    case "issues":
    case "issueRuns":
    case "conversationOverrides":
    case "connectorDrafts":
    case "agentTeamBoard":
    case "agentTasks":
    case "agentTaskAttempts":
      return readUpdatedDelta(table, since, { pageRows: DELTA_PAGE_ROWS })
    default:
      throw new Error(`unknown sync table: ${table}`)
  }
}

/**
 * A table whose paged clients continue by revision ({@link REVISION_CURSOR_SYNC_TABLES}),
 * read whole for a client without that cursor yet. The answer carries the
 * cursor to continue with, so its clocks are read in the rows' own snapshot.
 */
async function readRevisionTableDelta<R, W extends UpdatedAtRow>(
  table: SyncableTable,
  since: number,
  reader: TableDeltaReader<R, W> & { project?: (rows: W[]) => Promise<W[]> }
): Promise<SyncDelta<W>> {
  const db = getDb()
  const { snapshot, revision, deletedRevision } = await db.transaction(
    "r",
    [db.table(SYNC_TABLE_SOURCES[table]), db.syncTombstones, db.messageSyncClock],
    async () => {
      const revisionOf = async (clock: string) =>
        (await db.messageSyncClock.get(clock as never))?.revision ?? 0
      return {
        snapshot: await readTableSnapshot(table, since, reader, db),
        // A numeric watermark cannot acknowledge stamped rows with an older
        // remote updatedAt. Drain those revisions once on the next token pull.
        revision: since === 0 ? await revisionOf(SYNC_REVISION_CLOCK_OF[table]!) : 0,
        deletedRevision: since === 0 ? await revisionOf("syncTombstones") : undefined,
      }
    }
  )
  const nextCursor: PagedSyncCursor = {
    version: 2,
    table,
    at: revision,
    id: "",
    // A legacy number may have come from a newer upsert. It cannot prove
    // delivery of older or tied deletions, including pre-revision markers.
    deletedAt: since === 0 ? snapshot.nextSince : 0,
    deletedRevision,
  }
  return {
    rows: reader.project ? await reader.project(snapshot.rows) : snapshot.rows,
    deleted_ids: snapshot.deletedIds,
    next_since: snapshot.nextSince,
    has_more: false,
    next_cursor: JSON.stringify(nextCursor),
  }
}

function readCharactersDelta(since: number): Promise<SyncDelta<Character>> {
  return readRevisionTableDelta("characters", since, {
    read: (db) => db.characters.where("updatedAt").above(since).toArray(),
    serves: (row) => !row.isBuiltIn,
  })
}

function readSkillsDelta(since: number): Promise<SyncDelta<Skill>> {
  return readRevisionTableDelta("skills", since, {
    read: (db) => db.skills.where("updatedAt").above(since).toArray(),
  })
}

async function projectSessionsForCompanion(
  rawRows: ChatSession[],
  pairedReader?: unknown
): Promise<ChatSession[]> {
  // Device bindings, unfinished shares, source paths, model selections and
  // cached run results belong to the Host. A phone requests its own results via the device-scoped
  // status RPC.
  const projected = rawRows.map((raw) => {
    const {
      hostBinding: _hostBinding,
      sharingAttempt: _sharingAttempt,
      importLocator: _importLocator,
      externalAgentModels: _externalAgentModels,
      remoteExternalOwners: _remoteExternalOwners,
      remoteExternalRunOutcomes: _remoteExternalRunOutcomes,
      ...row
    } = raw as ChatSession & { remoteExternalOwners?: unknown; remoteExternalRunOutcomes?: unknown }
    return row.executionContext
      ? { ...row, executionContext: portableExecutionContext(row.executionContext) }
      : row
  })
  return projectPersonalSessionHistories(projected, pairedReader)
}

function readSessionsDelta(since: number, pairedReader?: unknown): Promise<SyncDelta<ChatSession>> {
  return readRevisionTableDelta("sessions", since, {
    // The client applies this complete delta in slices. Send recent sessions
    // first so a cold sidebar fills with recent history before older rows.
    read: (db) => db.sessions.where("updatedAt").above(since).reverse().toArray(),
    project: (rows: ChatSession[]) => projectSessionsForCompanion(rows, pairedReader),
  })
}

function readMessagesDelta(
  since: number,
  pairedReader?: unknown
): Promise<SyncDelta<StoredMessage>> {
  const cursorOf = (row: StoredMessage) => row.createdAt
  const project = async (rows: StoredMessage[]) =>
    (await preparePairedHistory(rows, pairedReader)).messages
  if (since === 0) {
    // Cold-start fold: transfer only the newest global tail. The session rows
    // already carry list previews, and opening a conversation hydrates its
    // complete transcript through `message_get_by_session`. This bounds boot
    // payload/round-trips independently of account age while retaining full
    // history on demand.
    return readTableDelta<StoredMessage>("messages", since, {
      read: async (db) => {
        const newest = await db.messages
          .orderBy("[createdAt+id]")
          .reverse()
          .limit(MESSAGES_PAGE_SIZE)
          .toArray()
        // This one answer is all a client without the cursor gets of the tail.
        return newest.slice(0, Math.max(1, rowsWithinBytes(newest))).reverse()
      },
      cursorOf,
      project,
    })
  }
  // Incremental pulls still drain every newly-created row after the durable
  // cursor, in ascending order, so live/offline changes are never folded away.
  return readTableDelta<StoredMessage>("messages", since, {
    read: (db, limit) =>
      db.messages.where("[createdAt+id]").above([since, Dexie.maxKey]).limit(limit).toArray(),
    cursorOf,
    project,
    pageRows: MESSAGES_PAGE_SIZE,
  })
}

interface PagedSyncCursor {
  version: 1 | 2
  table: string
  at: number
  id: string
  deletedAt: number
  /** A baseline continuation is (deletedAt, deletedId) plus its clock cut. */
  deletedId?: string
  deletedClock?: number
  /** Once the baseline finishes, only the monotonic revision is needed. */
  deletedRevision?: number
  /** Legacy clients with a digest can replay their boundary once on upgrade. */
  deletedDigest?: string
  /**
   * `sessionUsage` and `executionRuns` version 1: the change clock read when this walk
   * by `at` began. When the walk ends the cursor turns into version 2 at this
   * revision, so every row written or corrected during the walk, however old
   * its `at`, still comes once. A version 1 cursor without it predates the
   * clock and walks the window again. The first `messages` walk keeps it too.
   */
  clock?: number
  /**
   * `messages` version 1: how much of the newest tail is still to be sent. The
   * walk goes back in time from (`at`, `id`), the oldest message sent so far.
   */
  tail?: number
}

/** Order-free digest of a set of ids: the SHA-256 of the sorted ids. */
async function idSetDigest(ids: readonly string[]): Promise<string> {
  return sha256String([...ids].sort().join("\u0000"))
}

const DELETION_PAGE_SIZE = 500

function decodeSyncCursor(table: string, since: number, value: string): PagedSyncCursor {
  if (!Number.isSafeInteger(since) || since < 0) throw new Error("invalid sync cursor")
  if (!value) return { version: 1, table, at: since, id: "", deletedAt: 0 }
  let cursor: PagedSyncCursor
  try {
    cursor = JSON.parse(value) as PagedSyncCursor
  } catch {
    throw new Error("invalid sync cursor")
  }
  const supportsV2 =
    table === "messages" ||
    table === "executionRuns" ||
    table === "sessionUsage" ||
    REVISION_CURSOR_SYNC_TABLES.has(table as SyncableTable)
  if (
    !cursor ||
    (cursor.version !== 1 && !(supportsV2 && cursor.version === 2)) ||
    (cursor.clock !== undefined && (!Number.isSafeInteger(cursor.clock) || cursor.clock < 0)) ||
    (cursor.tail !== undefined &&
      (!Number.isSafeInteger(cursor.tail) || cursor.tail < 1 || cursor.clock === undefined)) ||
    cursor.table !== table ||
    !Number.isSafeInteger(cursor.at) ||
    cursor.at < 0 ||
    !Number.isSafeInteger(cursor.deletedAt) ||
    cursor.deletedAt < 0 ||
    typeof cursor.id !== "string" ||
    cursor.id.length > 1024 ||
    (cursor.deletedId !== undefined &&
      (typeof cursor.deletedId !== "string" || cursor.deletedId.length > 1024)) ||
    (cursor.deletedClock !== undefined &&
      (!Number.isSafeInteger(cursor.deletedClock) || cursor.deletedClock < 0)) ||
    (cursor.deletedRevision !== undefined &&
      (!Number.isSafeInteger(cursor.deletedRevision) || cursor.deletedRevision < 0)) ||
    (cursor.deletedDigest !== undefined &&
      (typeof cursor.deletedDigest !== "string" || cursor.deletedDigest.length > 64)) ||
    value.length > 4096
  )
    throw new Error("invalid sync cursor")
  return cursor
}

/**
 * The deletions a paged pull sends, read BEFORE its rows from the same
 * database. In that order a row deleted mid-pull is either absent from the
 * rows (deleted before they were read) or its tombstone comes next pull
 * (deleted after the tombstones were read); read the other way round, the
 * response carried the row, dropped its tombstone as live, and moved the
 * deletion cursor past it for good.
 */
async function readPagedDeletions(
  db: ReturnType<typeof getDb>,
  table: SyncableTable,
  cursor: PagedSyncCursor
): Promise<{ ids: string[]; hasMore: boolean; error?: unknown }> {
  const baseline = cursor.deletedRevision === undefined
  const clock = async () => (await db.messageSyncClock.get("syncTombstones"))?.revision ?? 0
  // Take the cut before reading the first page. Later writes may sort on
  // either side of that page and are delivered by revision after the walk.
  const cut = baseline ? (cursor.deletedClock ?? (await clock())) : undefined
  let page: Awaited<ReturnType<typeof readTombstonesFrom>>
  try {
    page = await readTombstonesFrom(db, table, cursor.deletedAt, {
      limit: DELETION_PAGE_SIZE + 1,
      afterId: cursor.deletedId,
      revision: cursor.deletedRevision,
      includeBoundary: cursor.deletedDigest !== undefined,
    })
  } catch (error) {
    // Keep the deletion position. A row page may still advance, but the
    // client must continue the pull before it can mark this table complete.
    return { ids: [], hasMore: true, error }
  }
  let hasMore = page.length > DELETION_PAGE_SIZE
  const rows = page.slice(0, DELETION_PAGE_SIZE)
  const last = rows.at(-1)
  const ids = rows
    .filter((row) => cut === undefined || (row.syncRevision ?? 0) <= cut)
    .map((row) => row.id)
  // A recreated id may be on another row page. Check primary keys without
  // loading the live messages or run payloads.
  const live = ids.length
    ? new Set(await db.table(SYNC_TABLE_SOURCES[table]).where(":id").anyOf(ids).primaryKeys())
    : new Set()
  if (cut !== undefined) {
    if (last) cursor.deletedAt = last.deletedAt
    if (hasMore) {
      cursor.deletedId = last!.id
      cursor.deletedClock = cut
    } else {
      cursor.deletedRevision = cut
      delete cursor.deletedClock
      delete cursor.deletedId
      hasMore = (await clock()) > cut
    }
    // Older readers recognize the digest. Computing it once at migration
    // costs at most one page, regardless of how many ids share a timestamp.
    cursor.deletedDigest = await idSetDigest(
      rows.filter((row) => row.deletedAt === cursor.deletedAt).map((row) => row.id)
    )
  } else if (last) {
    cursor.deletedRevision = last.syncRevision
    cursor.deletedAt = Math.max(cursor.deletedAt, ...rows.map((row) => row.deletedAt))
    delete cursor.deletedDigest
  }
  return { ids: ids.filter((id) => !live.has(id)), hasMore }
}

/** Rows and deletions advance independently; a later deletion cannot skip unsent rows. */
async function readCursorDelta(
  table: SyncableTable,
  since: number,
  token: string,
  pairedReader?: unknown
): Promise<SyncDelta<unknown>> {
  const cursor = decodeSyncCursor(table, since, token)
  // One database for both halves of the delta: an account switch between the
  // reads must not pair one account's rows with another's deletions.
  const db = getDb()
  const deleted = await readPagedDeletions(db, table, cursor)
  let rows: UpdatedAtRow[] = []
  let hasMore = false
  // Set when a branch places the cursor itself rather than at its last row.
  let positioned = table === "messages"
  let cursorOf = (row: UpdatedAtRow) => Number(row.updatedAt ?? row.createdAt ?? 0)
  const after = (row: UpdatedAtRow) =>
    cursorOf(row) > cursor.at || (cursorOf(row) === cursor.at && row.id > cursor.id)

  if (table === "messages") {
    cursorOf = (row) => (row as UpdatedAtRow & { syncRevision: number }).syncRevision
    const project = async (messages: StoredMessage[]) =>
      (await preparePairedHistory(messages, pairedReader)).messages
    if ((!token && since === 0) || cursor.tail !== undefined) {
      // Capture the tail and its change-clock cut in one read transaction.
      // A historical row edited after the cut is included by its revision,
      // regardless of its immutable creation timestamp.
      const left = cursor.tail ?? MESSAGES_PAGE_SIZE
      let newest: StoredMessage[] = []
      let head = 0
      await db.transaction("r", db.messages, db.messageSyncClock, async () => {
        const older =
          cursor.tail === undefined
            ? db.messages.orderBy("[createdAt+id]")
            : db.messages.where("[createdAt+id]").below([cursor.at, cursor.id])
        newest = await older.reverse().limit(left).toArray()
        head = (await db.messageSyncClock.get("singleton"))?.revision ?? 0
      })
      const cut = cursor.clock ?? head
      const page = await cutWirePage(newest, left, project)
      rows = [...page.wire].reverse()
      if (page.hasMore) {
        const oldest = page.rows[page.rows.length - 1]
        cursor.at = oldest.createdAt
        cursor.id = oldest.id
        cursor.tail = left - page.rows.length
        cursor.clock = cut
        hasMore = true
      } else {
        cursor.at = cut
        cursor.id = ""
        delete cursor.tail
        delete cursor.clock
        cursor.version = 2
        hasMore = head > cut
      }
    } else {
      // v1 measured creation time. It cannot prove any modification was
      // delivered, so upgrade it by draining the revision index once.
      if (cursor.version === 1) {
        cursor.at = 0
        cursor.id = ""
      }
      const page = await cutWirePage(
        await db.messages
          .where("[syncRevision+id]")
          .above([cursor.at, Dexie.maxKey])
          .limit(MESSAGES_PAGE_SIZE + 1)
          .toArray(),
        MESSAGES_PAGE_SIZE,
        project
      )
      hasMore = page.hasMore
      rows = page.wire
      const last = page.rows.at(-1)
      if (last) {
        cursor.at = cursorOf(last)
        cursor.id = last.id
      }
      cursor.version = 2
    }
  } else if (table === "executionRuns") {
    positioned = true
    if (cursor.version === 1) {
      // Pre-revision rows have no index entry. Walk the old order once and
      // replay every write after this cut, including a late smaller tied id.
      if (cursor.clock === undefined) {
        cursor.clock = (await db.messageSyncClock.get("executionRuns"))?.revision ?? 0
        cursor.at = 0
        cursor.id = ""
      }
      const page = await cutWirePage(
        await db.executionRuns
          .where("updatedAt")
          .aboveOrEqual(cursor.at)
          .filter(after)
          .limit(RUN_PAGE_SIZE + 1)
          .toArray(),
        RUN_PAGE_SIZE
      )
      hasMore = page.hasMore
      const cut = cursor.clock
      const batch = page.rows
      // A filtered cursor yields raw records. Drop the local stamp explicitly
      // and leave writes made during the walk for the revision stream.
      for (const raw of batch) {
        const { syncRevision = 0, ...row } = raw as typeof raw & { syncRevision?: number }
        if (syncRevision <= cut) rows.push(row)
      }
      if (hasMore) {
        const last = batch.at(-1)!
        cursor.at = cursorOf(last)
        cursor.id = last.id
      } else {
        cursor.version = 2
        cursor.at = cut
        cursor.id = ""
        delete cursor.clock
        hasMore = ((await db.messageSyncClock.get("executionRuns"))?.revision ?? 0) > cut
      }
    } else {
      const page = await cutWirePage(
        await db.executionRuns
          .where("[syncRevision+id]")
          .above([cursor.at, Dexie.maxKey])
          .limit(RUN_PAGE_SIZE + 1)
          .toArray(),
        RUN_PAGE_SIZE
      )
      hasMore = page.hasMore
      rows = page.rows
      const last = rows.at(-1)
      if (last) cursor.at = (last as UpdatedAtRow & { syncRevision: number }).syncRevision
    }
  } else if (table === "goalEvents") {
    // Appended once, never edited: `ts` is the position and the event id
    // breaks ties (the `ts` index orders equal keys by primary key), so a page
    // boundary inside one millisecond neither repeats nor skips an event.
    cursorOf = (row) => (row as unknown as GoalEvent).ts
    const page = await cutWirePage(
      await db.chatGoalEvents
        .where("ts")
        .aboveOrEqual(cursor.at)
        .filter((event) => after(event as unknown as UpdatedAtRow))
        .limit(GOAL_EVENTS_PAGE_SIZE + 1)
        .toArray(),
      GOAL_EVENTS_PAGE_SIZE,
      (events) => events.map(projectGoalEventForSync)
    )
    hasMore = page.hasMore
    rows = page.wire as unknown as UpdatedAtRow[]
  } else if (table === "connectorHeartbeats") {
    cursorOf = (row) => (row as unknown as ConnectorHeartbeatRow).at
    if (!token && since === 0) cursor.at = Math.max(0, Date.now() - HEARTBEAT_FIRST_SYNC_WINDOW_MS)
    const page = await cutWirePage(
      await db.connectorHeartbeats
        .where("at")
        .aboveOrEqual(cursor.at)
        .filter(after)
        .limit(HEARTBEAT_PAGE_SIZE + 1)
        .toArray(),
      HEARTBEAT_PAGE_SIZE
    )
    hasMore = page.hasMore
    rows = page.rows
  } else if (REVISION_CURSOR_SYNC_TABLES.has(table)) {
    cursorOf = (row) => (row as UpdatedAtRow & { syncRevision?: number }).syncRevision ?? 0
    positioned = true
    const clockId = SYNC_REVISION_CLOCK_OF[table]!
    const project = async (stored: UpdatedAtRow[]) => {
      if (table === "sessions")
        return (await projectSessionsForCompanion(
          stored as unknown as ChatSession[],
          pairedReader
        )) as unknown as UpdatedAtRow[]
      return table === "projects" ? stored.map(projectProjectForSync) : stored
    }
    if ((!token && since === 0) || (cursor.version === 1 && cursor.clock !== undefined)) {
      // Rows predating the revision index still need a baseline. Keep the
      // first page's clock cut while walking the immutable primary key, then
      // drain writes behind the walk (even those with older wall timestamps).
      let head = 0
      let read: UpdatedAtRow[] = []
      await db.transaction("r", db.table(table), db.messageSyncClock, async () => {
        head = (await db.messageSyncClock.get(clockId))?.revision ?? 0
        read = await db
          .table(table)
          .where(":id")
          .above(cursor.id)
          .limit(REVISION_PAGE_SIZE + 1)
          .toArray()
      })
      const cut = cursor.clock ?? head
      const page = await cutWirePage(read, REVISION_PAGE_SIZE, project)
      rows = page.wire
      if (page.hasMore) {
        hasMore = true
        cursor.clock = cut
        cursor.id = page.rows[page.rows.length - 1].id
      } else {
        cursor.at = cut
        cursor.id = ""
        cursor.version = 2
        delete cursor.clock
        hasMore = head > cut
      }
    } else {
      if (cursor.version === 1) {
        cursor.at = 0
        cursor.id = ""
      }
      const page = await cutWirePage<UpdatedAtRow>(
        await db
          .table(table)
          .where("[syncRevision+id]")
          .above([cursor.at, Dexie.maxKey])
          .limit(REVISION_PAGE_SIZE + 1)
          .toArray(),
        REVISION_PAGE_SIZE,
        project
      )
      hasMore = page.hasMore
      rows = page.wire
      const last = page.rows.at(-1)
      if (last) {
        cursor.at = cursorOf(last)
        cursor.id = last.id
      }
      cursor.version = 2
    }
    if (table === "characters") {
      rows = rows.filter((row) => !(row as unknown as Character).isBuiltIn)
    }
  } else if (table === "sessionUsage") {
    const usage = await readSessionUsagePage(db, cursor, !token && since === 0)
    rows = usage.rows
    hasMore = usage.hasMore
    positioned = true
  } else {
    cursorOf = (row) => runActivityAt(row as unknown as WorkflowRunRow)
    if (!token && since === 0) cursor.at = Math.max(0, Date.now() - RUN_FIRST_SYNC_WINDOW_MS)
    const page = await cutWirePage(
      await db.workflowRuns
        .where("[syncActivityAt+id]")
        .above([cursor.at, cursor.id])
        .limit(RUN_PAGE_SIZE + 1)
        .toArray(),
      RUN_PAGE_SIZE,
      (runs) => runs.map(projectRunForSync)
    )
    hasMore = page.hasMore
    rows = page.wire
  }
  const last = rows.at(-1)
  const next: PagedSyncCursor = {
    ...cursor,
    ...(last && !positioned ? { at: cursorOf(last), id: last.id } : {}),
  }
  const nextCursor = JSON.stringify(next)
  if ("error" in deleted && nextCursor === token) throw deleted.error
  return {
    rows,
    deleted_ids: excludeLiveIds(rows, deleted.ids),
    next_since: Math.max(
      since,
      next.deletedAt,
      table === "executionRuns"
        ? Math.max(0, ...rows.map(cursorOf))
        : // The message walk stands at a creation time, which is no revision.
          next.tail !== undefined
          ? next.clock!
          : next.at
    ),
    next_cursor: nextCursor,
    has_more: hasMore || deleted.hasMore,
  }
}

/**
 * One page of usage rows for a paged client; moves `cursor` to the next one.
 *
 * Version 1 walks the 90-day window by `at` (the message id breaks ties) with
 * the usage change clock it read first; version 2 walks the revision index
 * from that clock on. `at` alone is when the money was spent, not when the row
 * was written, so a walk by `at` never sees a late row behind it or a row
 * corrected after it was sent; the revision walk sees both. Rows
 * written before the revision existed carry none and are only in the first
 * walk, which is why a cursor from before the clock walks the window again.
 */
async function readSessionUsagePage(
  db: ReturnType<typeof getDb>,
  cursor: PagedSyncCursor,
  cold: boolean
): Promise<{ rows: UpdatedAtRow[]; hasMore: boolean }> {
  if (cursor.version === 2) {
    const page = await cutWirePage(
      await db.sessionUsage
        .where("[syncRevision+messageId]")
        .above([cursor.at, Dexie.maxKey])
        .limit(SESSION_USAGE_PAGE_SIZE + 1)
        .toArray(),
      SESSION_USAGE_PAGE_SIZE
    )
    const last = page.rows.at(-1) as (SessionUsageRow & { syncRevision?: number }) | undefined
    if (last?.syncRevision !== undefined) {
      cursor.at = last.syncRevision
      cursor.id = last.messageId
    }
    return {
      rows: page.rows
        .filter(syncsSessionUsage)
        .map(sessionUsageWireRow) as unknown as UpdatedAtRow[],
      hasMore: page.hasMore,
    }
  }
  let read: SessionUsageRow[] = []
  if (cold || cursor.clock === undefined) {
    cursor.at = Math.max(0, Date.now() - SESSION_USAGE_FIRST_SYNC_WINDOW_MS)
    cursor.id = ""
  }
  const after = (row: SessionUsageRow) =>
    row.at > cursor.at || (row.at === cursor.at && row.messageId > cursor.id)
  const readPage = () =>
    db.sessionUsage
      .where("at")
      .aboveOrEqual(cursor.at)
      .filter((row) => syncsSessionUsage(row) && after(row))
      .limit(SESSION_USAGE_PAGE_SIZE + 1)
      .toArray()
  if (cursor.clock === undefined) {
    // The clock and the first page in one read: a write after it carries a
    // later revision, so the revision walk picks it up.
    await db.transaction("r", db.sessionUsage, db.messageSyncClock, async () => {
      read = await readPage()
      cursor.clock = (await db.messageSyncClock.get("sessionUsage"))?.revision ?? 0
    })
  } else {
    read = await readPage()
  }
  const page = await cutWirePage(read, SESSION_USAGE_PAGE_SIZE, (usage) =>
    usage.map(sessionUsageWireRow)
  )
  const rows = page.wire as unknown as UpdatedAtRow[]
  const last = page.rows.at(-1)
  if (last) {
    cursor.at = last.at
    cursor.id = last.messageId
  }
  if (page.hasMore) return { rows, hasMore: true }
  // The window is sent: from here on, every change since the clock.
  cursor.version = 2
  cursor.at = cursor.clock ?? 0
  cursor.id = ""
  delete cursor.clock
  return { rows, hasMore: true }
}

/**
 * A table read as it is stored, by an indexed `updatedAt` that every writer of
 * it stamps. `pageRows` is for the ones that grow with use
 * ({@link TableDeltaReader.pageRows}).
 */
function readUpdatedDelta<R = UpdatedAtRow>(
  table: SyncableTable,
  since: number,
  options: Pick<TableDeltaReader<R>, "pageRows"> = {}
): Promise<SyncDelta<R>> {
  return readTableDelta<R>(table, since, {
    read: (db, limit) =>
      db.table<R>(SYNC_TABLE_SOURCES[table]).where("updatedAt").above(since).limit(limit).toArray(),
    ...options,
  })
}

/**
 * Saved chat templates.
 *
 * `updatedAt` is indexed and stamped by `createChatTemplate` and
 * `updateChatTemplate`, so this is a plain range read. `recordChatTemplateUse`
 * writes the row without touching it, which is deliberate: the usage counters
 * fire on every send and change nothing the phone renders, so they stay out of
 * the cursor rather than pushing the whole row across the wire per message.
 */
function readChatTemplatesDelta(since: number): Promise<SyncDelta<unknown>> {
  return readRevisionTableDelta("chatTemplates", since, {
    read: (db) => db.chatTemplates.where("updatedAt").above(since).toArray(),
  })
}

function readTemplatePackagesDelta(since: number): Promise<SyncDelta<unknown>> {
  return readTableDelta("templatePackages", since, {
    read: (db) => db.templatePackages.where("importedAt").above(since).toArray(),
    cursorOf: (row) => row.importedAt,
    wire: (row) => ({ ...row, updatedAt: row.importedAt }),
  })
}

/**
 * Workflow RUN history. Unlike the other tables, run rows carry no
 * `updatedAt` — a run is written at creation (`startedAt`) and again at
 * completion (`completedAt`), and the mobile run surfaces only care about the
 * status flip across those two moments. So the cursor rides
 * `max(startedAt, completedAt)`: a run crosses the wire once when it starts
 * (status "running") and once when it finishes (final status), which is
 * exactly what the library badges / runs feed need.
 *
 * Both `startedAt` and `completedAt` are indexed (schema v22), so we union the
 * two range queries instead of scanning the whole table. The first sync
 * (`since === 0`) is bounded to the last 30 days, and the result is paged
 * (oldest-activity first) so a heavy run history streams across several pulls
 * rather than one multi-MB payload — each run embeds its `workflowSnapshot`.
 */
const RUN_FIRST_SYNC_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
const RUN_PAGE_SIZE = 200

function runActivityAt(run: WorkflowRunRow): number {
  return Math.max(run.startedAt ?? 0, run.completedAt ?? 0)
}

/**
 * Strip the fields that only mean something on the machine that wrote them.
 *
 * `lease.expiresAt` is an absolute timestamp from the *executing desktop's*
 * clock, and the receiving client judges liveness with its own `Date.now()`
 * (`run-lease.ts:isLive`). Copying the row whole therefore hands a phone a
 * lease it can consider live or stale purely by clock skew, owned by an
 * `ownerId` that names a process it cannot reach. `cancelRequestedAt` is the
 * same shape of mistake: it is a request addressed to the lease holder.
 *
 * `draftScope` is the executing Host's own resume record for a draft run, and
 * its `seedOutputs` are step outputs — detail that, like the run's events,
 * stays on the Host that executes it.
 *
 * Nothing downstream of the sync needs any of these — the mobile surfaces read
 * status and timing — so they are projected out rather than translated.
 */
function projectRunForSync(run: WorkflowRunRow): WorkflowRunRow {
  if (
    run.lease === undefined &&
    run.cancelRequestedAt === undefined &&
    run.draftScope === undefined
  ) {
    return run
  }
  const {
    lease: _lease,
    cancelRequestedAt: _cancelRequestedAt,
    draftScope: _draftScope,
    ...remote
  } = run
  return remote as WorkflowRunRow
}

function readWorkflowRunsDelta(since: number): Promise<SyncDelta<WorkflowRunRow>> {
  // Floor the first full sync to a recent window so a years-deep run history
  // doesn't hydrate in one shot; incremental pulls use the real cursor.
  const floor = since === 0 ? Math.max(0, Date.now() - RUN_FIRST_SYNC_WINDOW_MS) : since
  return readTableDelta("workflowRuns", since, {
    read: async (db) => {
      const started = await db.workflowRuns.where("startedAt").above(floor).toArray()
      const completed = await db.workflowRuns.where("completedAt").above(floor).toArray()
      return [...new Map([...started, ...completed].map((run) => [run.id, run])).values()]
    },
    cursorOf: runActivityAt,
    wire: projectRunForSync,
    pageRows: RUN_PAGE_SIZE,
  })
}

/**
 * Per-session unread pointers.
 *
 * Two shapes worth naming. The primary key is `sessionId`, not `id`, so the
 * wire row carries an `id` alias for the generic client handler; the handler
 * strips it again before writing. And the cursor is `updatedAt` rather than
 * `lastReadAt`, because `bumpUnread` preserves `lastReadAt` on purpose, so a
 * conversation going unread would otherwise never advance the watermark.
 * Legacy rows predate `updatedAt` and fall back to `lastReadAt`, which crosses
 * them once.
 *
 * No tombstones: a deleted session is already tombstoned on `sessions`, and an
 * orphaned state row counts toward nothing, because every reader resolves the
 * session before counting it (`aggregateGuildUnread` drops the misses).
 */
function readSessionStateDelta(since: number): Promise<SyncDelta<unknown>> {
  return readTableDelta("sessionState", since, {
    // A row crosses when its unread pointer or its attention state (snooze,
    // handled errors; ADR-0270 §4) moved. The wire `updatedAt` stays the unread
    // watermark a device read reports back, so the cursor reads both instead.
    read: async (db) =>
      (await db.sessionState.toArray()).filter((row) => sessionStateSyncWatermark(row) > since),
    cursorOf: sessionStateSyncWatermark,
    wire: (row) => ({
      ...row,
      id: row.sessionId,
      updatedAt: row.updatedAt ?? row.lastReadAt ?? 0,
    }),
  })
}

/**
 * Distilled drafts awaiting review.
 *
 * `TwinDraft` has no `updatedAt` at all — a draft is written once and then
 * mutated exactly once more, when it is reviewed. So the cursor is
 * `max(createdAt, reviewedAt)`: without the review half, a phone that pulled a
 * draft while it was pending would never learn it had been accepted, and the
 * review queue would keep offering an action the Host has already taken.
 *
 * Full scan rather than a range read because the table indexes neither field
 * (`&id, twinId, jobId, kind, status, ...`). Drafts are bounded by the output
 * of the distill jobs a user has actually run, which is the same shape
 * `readSessionStateDelta` and `readTwinProfileDelta` already scan. Adding an
 * index here would cost every existing install a schema upgrade for a table
 * measured in tens of rows.
 */
function readTwinDraftsDelta(since: number): Promise<SyncDelta<unknown>> {
  const changedAt = (row: { createdAt?: number; reviewedAt?: number }) =>
    Math.max(row.createdAt ?? 0, row.reviewedAt ?? 0)
  return readTableDelta("twinDrafts", since, {
    read: async (db) => (await db.twinDrafts.toArray()).filter((row) => changedAt(row) > since),
    cursorOf: changedAt,
    wire: (row) => ({ ...row, updatedAt: changedAt(row) }),
  })
}

/**
 * Workspaces.
 *
 * `Project` stores `createdAt` / `updatedAt` / `lastAccessedAt` as `Date`
 * objects, which JSON turns into ISO strings. The three consumers on the
 * phone (the header chip, the switcher, and the issue board's scope) sort and
 * compare them, so the wire carries epoch ms and `handlers/issues.ts` revives
 * them. Sending the `Date`s untouched would put strings in Dexie where the
 * type promises `Date`, which fails at the first `.getTime()`.
 *
 * The table indexes only `id` and `lastAccessedAt`, so this scans. There are
 * as many rows as the user has workspaces.
 */
function readProjectsDelta(since: number): Promise<SyncDelta<unknown>> {
  const updatedAt = (row: { updatedAt: Date | number | string }) =>
    new Date(row.updatedAt).getTime()
  return readRevisionTableDelta("projects", since, {
    read: async (db) => (await db.projects.toArray()).filter((row) => updatedAt(row) > since),
    cursorOf: updatedAt,
    wire: (row) => projectProjectForSync(row),
  })
}

function projectProjectForSync(row: UpdatedAtRow | Project): UpdatedAtRow {
  const { createdAt, updatedAt, lastAccessedAt } = row as Pick<
    Project,
    "createdAt" | "updatedAt" | "lastAccessedAt"
  >
  return {
    ...row,
    createdAt: new Date(createdAt).getTime(),
    updatedAt: new Date(updatedAt).getTime(),
    ...{ lastAccessedAt: new Date(lastAccessedAt).getTime() },
  }
}

/** A workspace's environments, whole for the owner's own devices, which show and edit them. */
function readProjectEnvironmentsDelta(
  since: number,
  pairedReader: unknown
): Promise<SyncDelta<unknown>> {
  return readTableDelta<ProjectEnvironment>("projectEnvironments", since, {
    read: (db) => db.projectEnvironments.where("updatedAt").above(since).toArray(),
    ...(pairedReader === "owner" ? {} : { wire: environmentOutline }),
  })
}

/**
 * The activity trail.
 *
 * An event is appended and never edited, so it carries no `updatedAt` and the
 * cursor is `ts`, which is indexed. The watermark is passed explicitly rather
 * than aliased onto the row: an `updatedAt` written here would end up
 * persisted on a type that has no such field.
 */
async function readIssueEventsDelta(since: number): Promise<SyncDelta<unknown>> {
  const { issueEventsForSync } = await import("@/lib/db/issue-events")
  return readTableDelta("issueEvents", since, {
    read: (db, limit) => db.issueEvents.where("ts").above(since).limit(limit).toArray(),
    cursorOf: (row) => row.ts,
    wire: (row) => issueEventsForSync([row])[0],
    pageRows: DELTA_PAGE_ROWS,
  })
}

function readTwinProfileDelta(since: number): Promise<SyncDelta<unknown>> {
  return readTableDelta("twinProfile", since, {
    // Not indexed, and rows older than the field have none.
    read: async (db) =>
      (await db.twinProfile.toArray()).filter((row) => Number(row.updatedAt ?? 0) > since),
  })
}

function readPluginsDelta(since: number): Promise<SyncDelta<unknown>> {
  return readTableDelta("plugins", since, {
    read: (db) => db.plugins.where("updatedAt").above(since).toArray(),
    // Plugin storage belongs to the execution host, including encrypted values.
    wire: ({ storage: _storage, ...row }) => row,
  })
}

function readPluginCogsetStateDelta(since: number): Promise<SyncDelta<unknown>> {
  return readTableDelta("pluginCogsetState", since, {
    // A singleton, so there is no index worth keeping on `updatedAt`.
    read: async (db) =>
      (await db.pluginCogsetState.toArray()).filter((row) => row.updatedAt > since),
  })
}

/**
 * Durable terminal command history (ADR-0039). Unlike every other
 * synced table, `terminalHistory` rows carry no `updatedAt`/`createdAt` — the
 * only monotonic field is `ts` (last-execution epoch ms), which schema v74
 * indexes. So we range-query on `ts` and ride the cursor on it, the way
 * `readWorkflowRunsDelta` cursors on `max(startedAt, completedAt)`.
 *
 * Re-run semantics are correct as-is: re-executing a command bumps `ts` on the
 * same `id`, so the row re-crosses the wire and the phone's `bulkPut`
 * overwrites in place. Prune-deletions are not tombstoned (same as
 * mcpServers/settings) — the phone ages stale rows out passively.
 */
function readTerminalHistoryDelta(since: number): Promise<SyncDelta<TerminalHistoryRow>> {
  return readTableDelta("terminalHistory", since, {
    read: (db, limit) => db.terminalHistory.where("ts").above(since).limit(limit).toArray(),
    cursorOf: (row) => row.ts,
    pageRows: DELTA_PAGE_ROWS,
  })
}

/**
 * The status PROJECTION of one outbound job as mirrored to a thin client
 * (ADR-0131). Deliberately excludes the payload — `request.segments` is
 * emptied and only the delivery-target reference + metadata travel — so the
 * wire carries delivery state, not message bodies (those already sync
 * through `messages`), and a client can never re-dispatch it:
 * `nextAttemptAt: 0` + `syncedFromHost: true` keep it out of every local
 * runner query (`lib/db/outbound-jobs.ts:isLocallyDispatchable`).
 */
export type OutboundQueueProjectionRow = Pick<
  OutboundJobRow,
  | "id"
  | "adapterId"
  | "conversationKey"
  | "status"
  | "lastError"
  | "lastErrorCode"
  | "attempts"
  | "createdAt"
  | "updatedAt"
  | "orderSeq"
  | "source"
  | "platformMessageId"
  | "pendingReceipt"
  | "claimedAt"
  | "platformCheckedAt"
  | "deliveredParts"
  | "idempotencyKey"
> & {
  request: Pick<OutboundRequest, "conversationRef" | "metadata"> & { segments: [] }
  nextAttemptAt: 0
  syncedFromHost: true
}

export function projectOutboundJobRow(row: OutboundJobRow): OutboundQueueProjectionRow {
  return {
    id: row.id,
    adapterId: row.adapterId,
    conversationKey: row.conversationKey,
    status: row.status,
    ...(row.lastError !== undefined ? { lastError: row.lastError } : {}),
    ...(row.lastErrorCode !== undefined ? { lastErrorCode: row.lastErrorCode } : {}),
    attempts: row.attempts,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? row.createdAt,
    ...(row.orderSeq !== undefined ? { orderSeq: row.orderSeq } : {}),
    source: row.source,
    ...(row.platformMessageId !== undefined ? { platformMessageId: row.platformMessageId } : {}),
    ...(row.pendingReceipt ? { pendingReceipt: { ...row.pendingReceipt } } : {}),
    // What a person needs to say whether an unconfirmed message arrived.
    ...(row.claimedAt !== undefined ? { claimedAt: row.claimedAt } : {}),
    ...(row.platformCheckedAt !== undefined ? { platformCheckedAt: row.platformCheckedAt } : {}),
    ...(row.deliveredParts
      ? { deliveredParts: row.deliveredParts.map((part) => ({ ...part })) }
      : {}),
    idempotencyKey: row.idempotencyKey,
    request: {
      conversationRef: row.request.conversationRef,
      segments: [],
      metadata: row.request.metadata,
    },
    nextAttemptAt: 0,
    syncedFromHost: true,
  }
}

function readOutboundQueueDelta(since: number): Promise<SyncDelta<OutboundQueueProjectionRow>> {
  return readTableDelta("outboundQueue", since, {
    read: (db, limit) => db.outboundQueue.where("updatedAt").above(since).limit(limit).toArray(),
    // Never re-export a projection this host itself mirrored from a further
    // upstream host (desktop-as-thin-client): its own paired phones would see a
    // row this host does not own.
    serves: (row) => row.syncedFromHost !== true,
    wire: projectOutboundJobRow,
    pageRows: DELTA_PAGE_ROWS,
  })
}

// ── The Bot control plane ────────────────────────────────────────────────
//
// Three tables, three different shapes, and the differences are the point.
//
// A DEFINITION is what a Bot is, and every field of it is already visible in
// the console, so it crosses whole. Only the ones a person wrote are in this
// table at all: a plugin's live in the registry overlay and come and go with
// the plugin, so a mirror carries no plugin state with it.
//
// An INSTALLATION is what a Bot is bound to, and three of its fields are not
// the client's business. `triggerState` is the runner's own cursor and
// watermark: mirrored back it is one write away from rewinding a poll.
// `credentialBindings` names integration accounts and auth sessions, and the
// answer the client actually needs is already folded into `status`.
// `config` is arbitrary user input with no editor on the far side this round.
//
// A DELIVERY crosses as status only. `envelope` holds the entire inbound event
// payload, which is why this table is classified `encrypted-content`, and
// `dedupKey` is a UNIQUE index: pushing the host's key into the client's
// unique index reserves a `ConstraintError` for the first time two hosts
// mirror into one device.

/**
 * `botInstallations` minus the three fields a mirror must not carry.
 *
 * `syncedFromHost` is what stops the client's scheduler reconciler from
 * turning another Host's armed cron trigger into a local task
 * (`syncBotTriggerSchedules`).
 */
export type BotInstallationProjectionRow = Pick<
  BotInstallationRow,
  | "id"
  | "definitionId"
  | "definitionSource"
  | "pinnedVersion"
  | "scope"
  | "workspaceId"
  | "projectId"
  | "status"
  | "triggerInputSlots"
  | "paused"
  | "triggerOverrides"
  | "owner"
  | "createdAt"
  | "updatedAt"
> & {
  config: Record<string, never>
  credentialBindings: Record<string, never>
  syncedFromHost: true
}

export function projectBotInstallationRow(row: BotInstallationRow): BotInstallationProjectionRow {
  return {
    id: row.id,
    definitionId: row.definitionId,
    definitionSource: row.definitionSource,
    pinnedVersion: row.pinnedVersion,
    scope: row.scope,
    ...(row.workspaceId !== undefined ? { workspaceId: row.workspaceId } : {}),
    ...(row.projectId !== undefined ? { projectId: row.projectId } : {}),
    status: row.status,
    ...(row.triggerInputSlots ? { triggerInputSlots: row.triggerInputSlots } : {}),
    ...(row.paused !== undefined ? { paused: row.paused } : {}),
    ...(row.triggerOverrides !== undefined ? { triggerOverrides: row.triggerOverrides } : {}),
    ...(row.owner !== undefined ? { owner: row.owner } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    config: {},
    credentialBindings: {},
    syncedFromHost: true,
  }
}

/**
 * `botEventDeliveries` reduced to what a status list can render.
 *
 * `runId` is kept because it is the key into `executionRuns`, which already
 * syncs: without it a mirrored delivery row is a dead end, and with it the
 * client can open the same run the host sees.
 */
export type BotDeliveryProjectionRow = Pick<
  BotEventDeliveryRow,
  | "id"
  | "eventId"
  | "installationId"
  | "triggerId"
  | "source"
  | "type"
  | "status"
  | "attempts"
  | "lastError"
  | "cancelledAt"
  | "runId"
  | "retryOf"
  | "receivedAt"
  | "updatedAt"
  | "settledAt"
> & {
  envelope: Pick<BotEventDeliveryRow["envelope"], "deliveryId" | "source" | "type">
  nextAttemptAt: 0
  syncedFromHost: true
}

export function projectBotDeliveryRow(row: BotEventDeliveryRow): BotDeliveryProjectionRow {
  return {
    id: row.id,
    eventId: row.eventId,
    installationId: row.installationId,
    triggerId: row.triggerId,
    source: row.source,
    type: row.type,
    status: row.status,
    ...(row.cancelledAt !== undefined ? { cancelledAt: row.cancelledAt } : {}),
    attempts: row.attempts,
    ...(row.lastError !== undefined ? { lastError: row.lastError } : {}),
    ...(row.runId !== undefined ? { runId: row.runId } : {}),
    // A Retry's link to the delivery it succeeds: the console's only way to
    // tell a retried row from one still waiting for its Retry.
    ...(row.retryOf !== undefined ? { retryOf: row.retryOf } : {}),
    receivedAt: row.receivedAt,
    updatedAt: row.updatedAt,
    ...(row.settledAt !== undefined ? { settledAt: row.settledAt } : {}),
    // A shell, not the event. The three fields left are the ones the row's own
    // columns already carry, kept so a reader that reaches through the
    // envelope finds the same answer instead of `undefined`.
    envelope: { deliveryId: row.envelope.deliveryId, source: row.source, type: row.type },
    // `nextAttemptAt: 0` makes the row MORE due, not less, so it is the fence
    // rather than the number that keeps a client from draining it. See
    // `isLocallyDispatchableBotDelivery`.
    nextAttemptAt: 0,
    syncedFromHost: true,
  }
}

function readBotInstallationsDelta(
  since: number
): Promise<SyncDelta<BotInstallationProjectionRow>> {
  return readTableDelta("botInstallations", since, {
    read: (db) => db.botInstallations.where("updatedAt").above(since).toArray(),
    // Never re-export a projection this host itself mirrored from a further
    // upstream Host: its own paired devices would see a row this host does not
    // own, and its `updatedAt` would keep winning the cursor race.
    serves: (row) => row.syncedFromHost !== true,
    wire: projectBotInstallationRow,
  })
}

/**
 * Deliveries changed since the cursor, by when they last changed and not by
 * when they arrived: the Host keeps a settled row until 14 days after it
 * SETTLED (and tombstones it then), so a delivery held past that by a paused
 * installation and completed today is still the Host's, and a client cut off
 * at its arrival never heard it finished.
 */
function readBotEventDeliveriesDelta(since: number): Promise<SyncDelta<BotDeliveryProjectionRow>> {
  return readTableDelta("botEventDeliveries", since, {
    read: (db, limit) =>
      db.botEventDeliveries.where("updatedAt").above(since).limit(limit).toArray(),
    serves: (row) => row.syncedFromHost !== true,
    wire: projectBotDeliveryRow,
    pageRows: DELTA_PAGE_ROWS,
  })
}

// ── The Inbox sidebar's host-only tables ─────────────────────────────────
//
// Five tables the Inbox reads that a thin client could only ever see empty.
// Each carries a different notion of "changed", so each cursor is its own.
// Contacts and callback bindings are still scanned: their "changed" is worked
// out from two fields, and the one is as large as the address book, the other
// as what the daily cleanup leaves.

/**
 * Usage a cold client pulls: the 90 days both sides keep (`sessionUsage`
 * retention), then incremental. Paged on the indexed `at`.
 */
export const SESSION_USAGE_FIRST_SYNC_WINDOW_MS = 90 * 24 * 60 * 60 * 1000
export const SESSION_USAGE_PAGE_SIZE = 500

/**
 * Whether a usage row crosses to paired devices. Rows the external usage index
 * scanned from this machine's own agent logs (`sourceId`) are rebuilt and
 * replaced by each rescan without tombstones, so they stay where they were
 * scanned.
 */
function syncsSessionUsage(row: SessionUsageRow): boolean {
  return !row.sourceId
}

/**
 * A usage row on the wire: keyed by `id`, its reply's message id. Its change
 * revision is this Host's own position, not the row's: the receiver stamps its
 * own.
 */
export function sessionUsageWireRow(row: SessionUsageRow): SessionUsageRow & { id: string } {
  const { syncRevision: _revision, ...wire } = row as SessionUsageRow & { syncRevision?: number }
  return { ...wire, id: row.messageId }
}

/**
 * Per-turn usage for a client that did not negotiate the paged cursor: the
 * same rows, bounded the way heartbeats are.
 */
function readSessionUsageDelta(since: number): Promise<SyncDelta<unknown>> {
  const floor = since === 0 ? Math.max(0, Date.now() - SESSION_USAGE_FIRST_SYNC_WINDOW_MS) : since
  return readTableDelta("sessionUsage", since, {
    read: (db, limit) =>
      db.sessionUsage.where("at").above(floor).filter(syncsSessionUsage).limit(limit).toArray(),
    serves: syncsSessionUsage,
    cursorOf: (row) => row.at,
    wire: sessionUsageWireRow,
    pageRows: SESSION_USAGE_PAGE_SIZE,
  })
}

/** Heartbeats a cold client pulls: the newest hour, then incremental. */
export const HEARTBEAT_FIRST_SYNC_WINDOW_MS = 60 * 60 * 1000
export const HEARTBEAT_PAGE_SIZE = 500

/**
 * Adapter heartbeat snapshots — append-only, cursored on the indexed `at`.
 *
 * A running adapter writes one every 30 s, so a first pull is floored to the
 * last hour (the health badge and the connection-loss banner only need the
 * newest snapshot per adapter) and paged by `at` so a busy host streams in
 * bounded slices. The host prunes after 48 h without tombstones; the client
 * handler ages its mirror out on the same window.
 */
function readConnectorHeartbeatsDelta(since: number): Promise<SyncDelta<ConnectorHeartbeatRow>> {
  const floor = since === 0 ? Math.max(0, Date.now() - HEARTBEAT_FIRST_SYNC_WINDOW_MS) : since
  return readTableDelta("connectorHeartbeats", since, {
    read: (db, limit) => db.connectorHeartbeats.where("at").above(floor).limit(limit).toArray(),
    cursorOf: (row) => row.at,
    pageRows: HEARTBEAT_PAGE_SIZE,
  })
}

/** When an identity row last changed: the writer stamp, or the sighting for legacy rows. */
export function identityChangedAt(row: Pick<PlatformIdentityRow, "updatedAt" | "lastSeenAt">) {
  return Number(row.updatedAt ?? row.lastSeenAt ?? 0)
}

/**
 * The contact directory behind the Inbox profile drawer.
 *
 * Cursored on `updatedAt` (non-indexed, stamped by every writer in
 * `lib/db/platform-identities.ts`) with `lastSeenAt` as the pre-field
 * fallback. `lastSeenAt` alone is not a cursor: a merge that absorbs a
 * contact keeps the primary's newer sighting, so the rewritten tree would
 * never re-cross. A whole-table scan is what `upsertIdentity` already does
 * on every inbound message, so the reader costs nothing new. Merges delete
 * the absorbed row through a tombstone.
 */
function readPlatformIdentitiesDelta(since: number): Promise<SyncDelta<PlatformIdentityRow>> {
  return readTableDelta("platformIdentities", since, {
    read: (db) => db.platformIdentities.filter((row) => identityChangedAt(row) > since).toArray(),
    cursorOf: identityChangedAt,
    pageRows: DELTA_PAGE_ROWS,
  })
}

/** When a callback binding last changed: written, or consumed. */
export function bindingActivityAt(
  row: Pick<ConnectorCallbackBindingRow, "createdAt" | "consumedAt">
): number {
  return Math.max(Number(row.createdAt ?? 0), Number(row.consumedAt ?? 0))
}

/**
 * Interactive-surface callback bindings.
 *
 * A row is written once (`createdAt`, indexed) and touched once more when a
 * consume-once kind fires (`consumedAt`, not indexed), so the cursor is the
 * later of the two and the read is the same bounded scan the daily cleanup
 * performs. Rows already expired at read time are skipped: the client would
 * only sweep them again. Deletions are TTL-driven and not tombstoned; the
 * client handler expires its mirror on the row's own `expiresAt`.
 */
function readConnectorCallbackBindingsDelta(
  since: number
): Promise<SyncDelta<ConnectorCallbackBindingRow>> {
  const now = Date.now()
  return readTableDelta("connectorCallbackBindings", since, {
    read: (db) =>
      db.connectorCallbackBindings.filter((row) => bindingActivityAt(row) > since).toArray(),
    serves: (row) => !(row.expiresAt !== undefined && row.expiresAt < now),
    cursorOf: bindingActivityAt,
    pageRows: DELTA_PAGE_ROWS,
  })
}

/**
 * Conversation folders. Every writer in `lib/db/session-folders.ts` stamps the
 * indexed `updatedAt` (create, rename, a reorder's moved rows), and a delete
 * leaves a `sessionFolders` tombstone, so this is a plain range read.
 */
function readSessionFoldersDelta(since: number): Promise<SyncDelta<SessionFolder>> {
  return readRevisionTableDelta("sessionFolders", since, {
    read: (db) => db.sessionFolders.where("updatedAt").above(since).toArray(),
  })
}

/**
 * Run-to-conversation delivery bindings behind the delegation chips.
 *
 * `updatedAt` is required on the row and stamped by every writer
 * (`updateExecutionRunBinding` fills it in when a patch omits it). One row
 * exists per run a conversation delegated and none is pruned, so the table
 * grows with the run history. Never deleted, so no tombstones.
 */
function readExecutionRunBindingsDelta(since: number): Promise<SyncDelta<ExecutionRunBinding>> {
  return readUpdatedDelta("executionRunBindings", since, { pageRows: DELTA_PAGE_ROWS })
}

/** Goal events one pull carries at most; a page boundary never splits a timestamp. */
export const GOAL_EVENTS_PAGE_SIZE = 500

/**
 * The goal event log (`chatGoalEvents`, wire name `goalEvents`), for a client
 * that did not negotiate the paged cursor (`readCursorDelta` is the normal
 * path). Events are appended once and never edited, so the indexed `ts` is
 * the watermark.
 *
 * Deletion needs no tombstone here: every host path that deletes events also
 * deletes and tombstones their goal, and the client drops a tombstoned goal's
 * events (`handlers/goals.ts`). The per-goal cap is mirrored client-side.
 */
function readGoalEventsDelta(since: number): Promise<SyncDelta<unknown>> {
  return readTableDelta("goalEvents", since, {
    read: (db, limit) => db.chatGoalEvents.where("ts").above(since).limit(limit).toArray(),
    cursorOf: (row) => row.ts,
    wire: projectGoalEventForSync,
    pageRows: GOAL_EVENTS_PAGE_SIZE,
  })
}

/**
 * Settings is a singleton row keyed `"singleton"`. We don't have a
 * per-row `updatedAt` field on it, so the rule is: emit the row whenever
 * the caller has never pulled it (`since === 0`) OR if it was changed
 * since the cursor. The mobile cache then warms once and any subsequent
 * pulls return an empty delta until the cursor is reset.
 */
async function readSettingsDelta(since: number): Promise<SyncDelta<unknown>> {
  const row = await getDb().settings.get("singleton")
  if (!row) return { rows: [], deleted_ids: [], next_since: since }
  const provisionedTurn = getProvisionedTurnSnapshot()
  const updatedAt = Math.max(
    Number((row as { updatedAt?: number }).updatedAt ?? 0),
    provisionedTurn.updatedAt
  )
  if (since === 0 || updatedAt > since) {
    const stampedProvisioned =
      provisionedTurn.expiresAt !== null
        ? provisionedTurn.servers.map((server) => ({
            ...server,
            expiresAt: provisionedTurn.expiresAt,
          }))
        : provisionedTurn.servers
    return {
      rows: [await projectMirroredSettings(row, stampedProvisioned, updatedAt)],
      deleted_ids: [],
      next_since: updatedAt > 0 ? updatedAt : Date.now(),
    }
  }
  return { rows: [], deleted_ids: [], next_since: since }
}

/**
 * Narrow the settings singleton to the fields a paired client is allowed to
 * see, before it goes on the wire.
 *
 * This used to emit the whole row. The client only *applied* the mirrored
 * subset, so the omission looked harmless — but the full row had already
 * crossed the wire, which meant every paired device received the host's
 * `apiKey`, `apiBaseUrl`, `providerSettings`, `customProviders`,
 * `searchProviders`, `skillsShToken`, `subscriptionSettings`, `webdavSync`
 * credentials and `networkProxy` auth. The `app_settings_update` allowlist
 * documented "provider configuration stays desktop-only", but that only ever
 * constrained the write direction; nothing constrained the read direction.
 *
 * Redacting at the source rather than at the client is the point: a client
 * cannot un-receive a secret, and non-first-party clients speak this same wire
 * protocol.
 */
async function projectMirroredSettings(
  row: AppSettings,
  provisionedTurnServers: RTCIceServer[],
  updatedAt: number
): Promise<Partial<AppSettings>> {
  // `id` and `updatedAt` are envelope fields, not preferences: the client keys
  // its singleton by `id` and the cursor arithmetic above reads `updatedAt`.
  const projected: Record<string, unknown> = {
    id: row.id,
    updatedAt,
  }
  // Every mirrored key, `null` for an unset one: a key the Host cleared (an
  // appearance reset drops the optional colour preset) has to reach the client
  // as a value, or JSON drops it and the client keeps the old one.
  const externalAgentDefault = isExternalAgentProviderId(row.defaultProvider)
  for (const key of CROSS_PLATFORM_SETTING_KEYS) {
    if (externalAgentDefault && (key === "defaultModel" || key === "defaultProvider")) {
      projected[key] = null
      continue
    }
    projected[key] = row[key] === undefined ? null : row[key]
  }
  const staticTurnServers = row.turnServers
    ? await resolveTurnServerCredentials(row.turnServers)
    : []
  if (row.turnServers !== undefined || provisionedTurnServers.length > 0) {
    projected.turnServers = [...staticTurnServers, ...provisionedTurnServers]
  }
  return projected as Partial<AppSettings>
}

/** Test-only — forget the shared listener. */
export function __resetInstalledForTests(): void {
  installDesktopSyncSource.reset()
}
