// Helpers used by the Clear-data section of the settings dialog. Each helper
// is destructive — the UI requires the user to type "DELETE" to confirm.

import Dexie from "dexie"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { clearAllCredentials } from "@/lib/browser/passwords"
import { clearBrowserPreviewData } from "@/lib/browser/preview-data"
import type { AppSettings, McpServer } from "@cognia/agent-config-types"
import { purgeWebMcpCredentialsForAccount } from "@/lib/mcp/credentials"
import {
  eraseMcpStoredCredentials,
  hasMcpStoredCredentials,
  listMcpStoredCredentials,
  mergeMcpStoredCredentials,
  withoutMcpStoredCredentials,
  type McpStoredCredentials,
} from "@/lib/mcp/stored-credentials"
import { forgetSyncSecretsForDatabases, type SyncSecret } from "@/lib/keyring/sync-secrets"
import { isCapacitor } from "@/lib/platform/detect"
import { isTauri } from "@/lib/tauri"
import {
  deleteMcpServersInTransaction,
  finishMcpServerDeletion,
  mcpServerDeletionTables,
} from "@/lib/db/mcp-servers"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { seedBuiltIns, SEED_STATE_MARKER_ID } from "@/lib/db/seed"
import { clearTemporarySessionAssets } from "@/lib/db/session-assets"
import { prepareBulkDeleteSessions } from "@/lib/db/sessions"
import { clearDraft } from "@/lib/db/chat-drafts"
import { preserveGeneratedVideoRecords } from "@/lib/db/files-library-items"
import {
  collectUnreferencedMessageMedia,
  isConversationRefSession,
} from "@/lib/db/message-media-refs"
import {
  CLEANUP_OWNERSHIP_TABLES,
  readCleanupRowOwnership,
  type CleanupRowOwnership,
} from "@/lib/storage/cleanup-ownership"
import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import { httpCredentialIdsOf } from "@/lib/credentials/http-credential"
import {
  eraseHttpCredentials,
  purgeWebHttpCredentials,
} from "@/lib/credentials/http-credential-store"
import { fusionDatabaseName } from "@/lib/router-fusion/gate/database-name"
import {
  deletePluginDatabasesForMain,
  listPluginDatabaseNamesForMain,
} from "@/lib/db/plugin-databases"
import { recordTombstones } from "@/lib/db/tombstones"
import { purgeDatabaseAppData } from "@/lib/tauri/account-app-data"
import {
  forgetProviderSecretsForDatabases,
  PROVIDER_SECRETS_REF_FIELD,
} from "@/lib/settings/provider-secret-store"
import {
  dropResetRecord,
  readResetRecord,
  writeResetRecord,
  type ResetCleanupStep,
  type ResetRecord,
  type ResetTarget,
} from "./reset-journal"
import { loggers } from "@cognia/logging"
import {
  BEHAVIOR_TELEMETRY_STORAGE_KEY,
  DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
  saveBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"

// Mirrors `LOGGING_TRANSPORTS_STORAGE_KEY` in `lib/logging/bootstrap.ts` without
// creating a kernel (`lib/data`) -> module (`lib/logging`) G2 dependency edge.
const LOGGING_TRANSPORTS_STORAGE_KEY = "cognia-logging-transports"

function clearLocalTelemetryState(): void {
  saveBehaviorTelemetrySettings({
    ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
    destinations: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.destinations },
    categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories },
  })
  if (typeof window === "undefined") return
  try {
    window.localStorage.removeItem(BEHAVIOR_TELEMETRY_STORAGE_KEY)
    window.localStorage.removeItem(LOGGING_TRANSPORTS_STORAGE_KEY)
  } catch {
    // Best effort: runtime state is already disabled.
  }
}

export type { ResetCleanupStep, ResetRecord } from "./reset-journal"

export type ClearableTable =
  "sessions" | "characters" | "skills" | "teams" | "promptPresets" | "mcpServers" | "settings"

/** Tables whose built-in rows come back from the app's own catalogs. */
const SEEDED_TABLES: readonly ClearableTable[] = ["characters", "skills", "teams", "promptPresets"]

export interface ClearTablesResult {
  /** What the cleared rows kept outside the database and could not be removed. */
  cleanupFailures: ResetCleanupStep[]
}

/**
 * Clear the named tables. Sessions also clear their associated messages,
 * draft/unread state and derived transcript/media indexes; skills clear their
 * files. Built-in characters, skills, teams and presets are seeded again
 * before this resolves.
 */
export async function clearTables(names: ClearableTable[]): Promise<ClearTablesResult> {
  if (names.length === 0) return { cleanupFailures: [] }
  const db = getDb()
  // Everything below belongs to this account, whichever one is active later.
  const localAccountId = getActiveAccountId()
  const wantsSessions = names.includes("sessions")
  const targetKey = getRuntimeTargetScopeKey()
  const assertActive = () => {
    if (getDb() !== db || getRuntimeTargetScopeKey() !== targetKey)
      throw new Error("clear_owner_changed")
  }
  const draftSessionIds = new Set<string>()
  const orphanCandidates = new Set<string>()
  let deletedMcpServers: McpServer[] = []
  // These are the legacy reset's orphan tables, not a second session cascade.
  const orphanTables = [
    db.messages,
    db.sessionState,
    db.chatDrafts,
    db.chatInputHistory,
    db.chatTurnSummaries,
    db.chatTranscriptIndexState,
  ] as const
  let rowOwnership: CleanupRowOwnership | undefined
  const refreshOwnership = async () => {
    const ownership = await readCleanupRowOwnership(db)
    assertActive()
    rowOwnership = ownership
    return ownership
  }
  let deletion: Awaited<ReturnType<typeof prepareBulkDeleteSessions>> = null
  if (wantsSessions) {
    const ownership = await refreshOwnership()
    // Mirrored conversations are left to their Host, including persisted
    // channel bindings and descendants protected by the storage cleanup guard.
    const ids = await db.sessions.filter((row) => ownership.allows("sessions", row)).primaryKeys()
    assertActive()
    deletion = await prepareBulkDeleteSessions(ids, {
      db,
      assertActive,
      allowsCleanupRow: (table, row) => rowOwnership?.allows(table, row) ?? false,
      async assertSessionsDeletable(sessionIds) {
        const ownership = await refreshOwnership()
        if (sessionIds.some((id) => !ownership.allows("sessions", { id })))
          throw new Error("Storage cleanup session ownership changed")
      },
    })
  }

  try {
    await db.transaction(
      "rw",
      // The canonical cascade owns its evolving table set. Keep a combined reset
      // atomic without maintaining a second copy of that set here.
      [
        ...(deletion?.tables ?? []),
        ...(wantsSessions
          ? [
              ...orphanTables,
              db.messageMediaRefs,
              db.messageMedia,
              db.mediaGenerationJobs,
              db.libraryItems,
              ...CLEANUP_OWNERSHIP_TABLES.map((name) => db.table(name)),
            ]
          : []),
        db.characters,
        db.skills,
        db.skillResources,
        db.teams,
        db.promptPresets,
        ...mcpServerDeletionTables(db),
        db.settings,
        db.syncTombstones,
        db.table("storageLayout"),
      ],
      async (transaction) => {
        assertActive()
        await deletion?.deleteInsideTransaction(transaction)
        if (wantsSessions) {
          const ownership = await refreshOwnership()
          const survivingIds = new Set(await db.sessions.toCollection().primaryKeys())
          const isOrphan = (row: { sessionId?: string }) =>
            typeof row.sessionId === "string" &&
            !survivingIds.has(row.sessionId) &&
            ownership.allows("sessions", { id: row.sessionId })
          // A reset also removes rows whose local session was already lost.
          // Host provenance still protects orphan rows through the same guard.
          const messageIds = await db.messages.filter(isOrphan).primaryKeys()
          const stateIds = await db.sessionState.filter(isOrphan).primaryKeys()
          await recordTombstones("messages", messageIds)
          await recordTombstones("sessionState", stateIds)
          for (const id of await db.chatDrafts.filter(isOrphan).primaryKeys())
            draftSessionIds.add(id)
          const videoSessionIds = new Set<string>()
          await db.mediaGenerationJobs
            .where("sessionId")
            .above("")
            .filter(isOrphan)
            .each((row) => {
              videoSessionIds.add(row.sessionId!)
            })
          await preserveGeneratedVideoRecords(db, [...videoSessionIds])
          const refs = db.messageMediaRefs.filter(
            (row) => isOrphan(row) && isConversationRefSession(row.sessionId)
          )
          const sourceHashes = new Set<string>()
          for (const ref of await refs.toArray()) {
            orphanCandidates.add(ref.hash)
            if (ref.sessionAsset) sourceHashes.add(ref.hash)
          }
          await refs.delete()
          for (const hash of sourceHashes) {
            if (!(await db.messageMediaRefs.where("hash").equals(hash).count()))
              await db.messageMedia.delete(hash)
          }
          for (const table of orphanTables) {
            await table.filter(isOrphan).delete()
          }
          await db.mediaGenerationJobs.where("sessionId").above("").filter(isOrphan).delete()
        }
        // Paired clients learn about a clear only through tombstones. Built-ins
        // are re-seeded on the Host and a paired client keeps its own, so only
        // user-authored rows are tombstoned: a built-in id in `deleted_ids`
        // would delete the client's seeded copy. Dropping the marker with the
        // rows is what makes the next seed run instead of skipping.
        if (names.some((name) => SEEDED_TABLES.includes(name)))
          await db.table("storageLayout").delete(SEED_STATE_MARKER_ID)
        const clearedAt = Date.now()
        if (names.includes("characters")) {
          const ids = await db.characters.filter((row) => !row.isBuiltIn).primaryKeys()
          await recordTombstones("characters", ids as string[], clearedAt)
          await db.characters.clear()
        }
        if (names.includes("skills")) {
          const ids = await db.skills.filter((row) => !row.isBuiltIn).primaryKeys()
          await recordTombstones("skills", ids as string[], clearedAt)
          await db.skills.clear()
          await db.skillResources.clear()
        }
        if (names.includes("teams")) await db.teams.clear()
        if (names.includes("promptPresets")) await db.promptPresets.clear()
        if (names.includes("mcpServers")) {
          deletedMcpServers = await db.mcpServers.toArray()
          await deleteMcpServersInTransaction(db, deletedMcpServers)
          // The summaries are what a paired client mirrors (`mcpServers` on the
          // wire), so one whose server is already gone goes too.
          const orphans = await db.mcpServerSummaries.toCollection().primaryKeys()
          await recordTombstones("mcpServers", orphans as string[], clearedAt)
          await db.mcpServerSummaries.clear()
          await db.mcpCapabilityCache.clear()
        }
        if (names.includes("settings")) await db.settings.clear()
        assertActive()
      }
    )
  } catch (error) {
    await deletion?.finish(false)
    throw error
  }
  await deletion?.finish(true)
  // Named by the database and account captured above, so this still finishes
  // when another account became active while the rows were being deleted.
  const cleanupFailures: ResetCleanupStep[] = []
  let mcpLeft: McpStoredCredentials = { secretRefs: [], oauthKeys: [] }
  // ADR-0256: clearing the settings row also clears its provider credentials
  // and withdraws local telemetry consent / transport storage (audit F01 sibling).
  if (names.includes("settings")) {
    clearLocalTelemetryState()
    const { failed } = await forgetProviderSecretsForDatabases([db.name])
    if (failed.length > 0) cleanupFailures.push("providerSecrets")
    const sync = await forgetSyncSecretsForDatabases([db.name])
    if (sync.failed.length > 0) cleanupFailures.push("syncSecrets")
  }
  if (deletedMcpServers.length > 0) {
    const left = await finishMcpServerDeletion(deletedMcpServers, { accountId: localAccountId })
    mcpLeft = left.credentials
    if (left.servers.length > 0) cleanupFailures.push("mcpSecrets")
  }
  if (cleanupFailures.length > 0) {
    loggers.store.warn("clear data: stored credentials could not all be removed", {
      steps: cleanupFailures,
    })
    oweCleanup({ databaseName: db.name, localAccountId }, cleanupFailures, mcpLeft)
  }
  assertActive()
  if (names.some((name) => SEEDED_TABLES.includes(name))) {
    try {
      await seedBuiltIns()
    } catch (error) {
      // The marker is gone, so the next start seeds them.
      loggers.store.warn("cleared built-ins could not be restored yet", { error: String(error) })
    }
  }
  if (wantsSessions)
    clearTemporarySessionAssets(undefined, {
      db,
      allowsSession: (id) => rowOwnership?.allows("sessions", { id }) ?? false,
    })
  // External cleanup follows the combined commit so rollback preserves drafts
  // and media. The canonical cascade already handles the sessions it deleted.
  for (const sessionId of draftSessionIds) {
    assertActive()
    try {
      await clearDraft(sessionId, { hostAlreadyCleared: true })
    } catch (error) {
      loggers.store.warn("cleared session draft cleanup failed", {
        sessionId,
        error: String(error),
      })
    }
  }
  assertActive()
  if (orphanCandidates.size > 0) {
    try {
      await collectUnreferencedMessageMedia(orphanCandidates, { db })
    } catch (error) {
      loggers.store.warn("cleared session media cleanup failed", { error: String(error) })
    }
  }
  return { cleanupFailures }
}

const noMcpCredentials = (): McpStoredCredentials => ({ secretRefs: [], oauthKeys: [] })

/** Add steps to what the database already owes from an earlier run. */
function oweCleanup(
  target: ResetTarget,
  steps: readonly ResetCleanupStep[],
  mcp: McpStoredCredentials
): void {
  const earlier = readResetRecord(target)
  const unlisted = earlier?.steps.includes("mcpSecrets") && earlier.mcp === null
  writeResetRecord({
    ...target,
    interrupted: earlier?.interrupted ?? false,
    steps: [...new Set([...(earlier?.steps ?? []), ...steps])],
    mcp: unlisted ? null : mergeMcpStoredCredentials(earlier?.mcp ?? noMcpCredentials(), mcp),
    workflowKeys: earlier ? earlier.workflowKeys : [],
  })
}

export interface ClearAllOptions {
  /** Also clear the device-scoped desktop browser password vault. */
  includePasswordVault?: boolean
  /** Test seam / override for password vault cleanup. */
  clearPasswordVault?: () => Promise<unknown>
}

export interface ClearAllResult {
  databaseReset: true
  cleanupFailures: ResetCleanupStep[]
}

/** What the live database uses now, so a late cleanup leaves it alone. */
interface LiveCredentials {
  providerSecrets: boolean
  sync: SyncSecret[]
  mcp: McpStoredCredentials
  workflowKeys: string[]
}

const listWorkflowKeys = async (db: CogniaDB): Promise<string[]> => [
  ...new Set((await db.workflows.toArray()).flatMap(httpCredentialIdsOf)),
]

/** The sync secrets a database set up again since the reset may have stored anew. */
function liveSyncSecrets(sync: AppSettings["webdavSync"]): SyncSecret[] {
  return [
    ...(sync?.baseUrl ? (["server-password"] as const) : []),
    ...(sync?.rememberPassphrase ? (["sync-passphrase", "subscription-passphrase"] as const) : []),
  ]
}

async function readLiveCredentials(db: CogniaDB): Promise<LiveCredentials> {
  const settings = (await db.settings.get("singleton")) as unknown as
    Record<string, unknown> | undefined
  return {
    providerSecrets: settings?.[PROVIDER_SECRETS_REF_FIELD] !== undefined,
    sync: liveSyncSecrets(settings?.webdavSync as AppSettings["webdavSync"]),
    mcp: await listMcpStoredCredentials(await db.mcpServers.toArray()),
    workflowKeys: await listWorkflowKeys(db),
  }
}

/**
 * Remove an MCP credential set. Without a list, Web can still drop everything
 * the account stored; a native keyring cannot be enumerated.
 */
async function removeMcpCredentials(
  mcp: McpStoredCredentials | null,
  localAccountId: string,
  live: McpStoredCredentials
): Promise<McpStoredCredentials | null> {
  if (mcp) return eraseMcpStoredCredentials(withoutMcpStoredCredentials(mcp, live), localAccountId)
  if (isTauri() || isCapacitor() || hasMcpStoredCredentials(live)) return null
  await purgeWebMcpCredentialsForAccount(localAccountId)
  return noMcpCredentials()
}

/**
 * Remove the keys of workflow steps and answer the ones still owed. The Web store
 * can drop everything the account stored, including keys no workflow names.
 */
async function removeWorkflowKeys(
  keys: string[] | null,
  localAccountId: string,
  live: string[]
): Promise<string[] | null> {
  if (live.length === 0 && (await purgeWebHttpCredentials(localAccountId))) return []
  if (!keys) return null
  return eraseHttpCredentials(
    keys.filter((id) => !live.includes(id)),
    localAccountId
  )
}

/**
 * Run the record's steps, writing down after each one what is still owed.
 * Returns the steps that failed.
 */
async function runCleanupSteps(
  record: ResetRecord,
  options: {
    /** Set when the database may have been in use since the reset. */
    live?: LiveCredentials
    clearPasswordVault?: () => Promise<unknown>
  } = {}
): Promise<ResetCleanupStep[]> {
  const { databaseName, localAccountId } = record
  const live = options.live ?? {
    providerSecrets: false,
    sync: [],
    mcp: noMcpCredentials(),
    workflowKeys: [],
  }
  const owed = { ...record, steps: [...record.steps] }
  const run: Record<ResetCleanupStep, () => Promise<void>> = {
    async providerSecrets() {
      // The database was set up again and its new credentials replaced the old
      // ones in the same entry: there is nothing left to remove.
      if (live.providerSecrets) return
      const { failed } = await forgetProviderSecretsForDatabases([databaseName])
      if (failed.length > 0) throw new Error("The secret store refused the deletion")
    },
    async syncSecrets() {
      const { failed } = await forgetSyncSecretsForDatabases([databaseName], live.sync)
      if (failed.length > 0) throw new Error("The keyring refused the deletion")
    },
    async mcpSecrets() {
      owed.mcp = await removeMcpCredentials(record.mcp, localAccountId, live.mcp)
      if (!owed.mcp || hasMcpStoredCredentials(owed.mcp))
        throw new Error("Some MCP credentials could not be removed")
    },
    async workflowKeys() {
      owed.workflowKeys = await removeWorkflowKeys(
        record.workflowKeys,
        localAccountId,
        live.workflowKeys
      )
      if (!owed.workflowKeys || owed.workflowKeys.length > 0)
        throw new Error("Some keys of workflow steps could not be removed")
    },
    async browserPreview() {
      await clearBrowserPreviewData()
    },
    async passwordVault() {
      if (options.clearPasswordVault) await options.clearPasswordVault()
      else if (isTauri()) await clearAllCredentials()
    },
    async appData() {
      if (!options.live) return purgeDatabaseAppData(localAccountId, databaseName)
      // The database may exist again: remove only the files no row accounts for.
      const { pruneUnownedVideoFiles } = await import("@/lib/storage/retention")
      const { status } = await pruneUnownedVideoFiles()
      if (status === "partial" || status === "failed")
        throw new Error("Some files are still in use")
    },
  }
  const failures: ResetCleanupStep[] = []
  for (const step of record.steps) {
    try {
      await run[step]()
      owed.steps = owed.steps.filter((entry) => entry !== step)
    } catch (error) {
      failures.push(step)
      loggers.store.warn("clear data: a cleanup step failed", { step, error: String(error) })
    }
    writeResetRecord(owed)
  }
  return failures
}

const activeResetTarget = (db: CogniaDB = getDb()): ResetTarget => ({
  databaseName: db.name,
  localAccountId: getActiveAccountId(),
})

/** What an earlier reset of the active database left unfinished, if anything. */
export function readUnfinishedReset(): ResetRecord | null {
  return readResetRecord(activeResetTarget())
}

/** Stop reporting it. Whatever is left behind stays where it is. */
export function dismissUnfinishedReset(): void {
  dropResetRecord(activeResetTarget())
}

/**
 * Try the unfinished steps again and return the ones that still fail. The
 * database may have been in use since the reset, so what it stores now is kept.
 */
export async function retryUnfinishedReset(
  options: { clearPasswordVault?: () => Promise<unknown> } = {}
): Promise<ResetCleanupStep[]> {
  const db = getDb()
  const record = readResetRecord(activeResetTarget(db))
  if (!record) return []
  // Before the page reloads the database does not exist yet, so nothing is live.
  const live = (await Dexie.exists(db.name)) ? await readLiveCredentials(db) : undefined
  return runCleanupSteps(record, { live, clearPasswordVault: options.clearPasswordVault })
}

/**
 * Drop the entire database. The page must reload afterwards so Dexie can
 * re-open and re-run the seed step.
 *
 * Its satellites go first: the per-plugin databases, which the main database's
 * directory helps to find, and the Router + Fusion ledger, which only describes
 * its sessions (deleting one that was never created is a no-op). Every deletion
 * is verified, like every other path that deletes a main database: one that
 * silently did nothing must not be reported as "all data cleared". A failure
 * here leaves the main database in place, and running the reset again finishes.
 *
 * What the database kept elsewhere goes next: its provider, backup sync, MCP
 * and workflow HTTP credentials (ADR-0256), the built-in browser's preferences and cookies (otherwise a reset
 * device stays signed in to every site the preview visited) and its files under
 * AppData. A step that fails is recorded and returned, never thrown: the data
 * is already gone. A file held open is removed by the retention sweep once no
 * job row accounts for it.
 */
export async function clearAll(options: ClearAllOptions = {}): Promise<ClearAllResult> {
  const db = getDb()
  const target = activeResetTarget(db)
  const mainName = db.name
  let mcp: McpStoredCredentials | null = null
  try {
    mcp = await listMcpStoredCredentials(await db.mcpServers.toArray())
  } catch (error) {
    loggers.store.warn("clear all: MCP credentials could not be listed", { error: String(error) })
  }
  let workflowKeys: string[] | null = null
  try {
    workflowKeys = await listWorkflowKeys(db)
  } catch (error) {
    loggers.store.warn("clear all: workflow keys could not be listed", { error: String(error) })
  }
  // Fails before anything is deleted when the plugin databases cannot be found.
  await listPluginDatabaseNamesForMain(mainName, { requireVerified: true })

  const earlier = readResetRecord(target)
  const steps = new Set<ResetCleanupStep>([
    "providerSecrets",
    "syncSecrets",
    "mcpSecrets",
    "workflowKeys",
    "browserPreview",
  ])
  if (options.includePasswordVault || earlier?.steps.includes("passwordVault"))
    steps.add("passwordVault")
  steps.add("appData")
  const record: ResetRecord = {
    ...target,
    interrupted: true,
    steps: [...steps],
    mcp: mcp && mergeMcpStoredCredentials(mcp, earlier?.mcp ?? noMcpCredentials()),
    workflowKeys: workflowKeys && [...new Set([...workflowKeys, ...(earlier?.workflowKeys ?? [])])],
  }
  writeResetRecord(record)
  await deletePluginDatabasesForMain(mainName, { verifyDeleted: true })
  const fusionName = fusionDatabaseName(mainName)
  for (const [name, remove] of [
    [fusionName, () => Dexie.delete(fusionName)],
    [mainName, () => db.delete()],
  ] as const) {
    await remove()
    if (await Dexie.exists(name))
      throw new Error(`Clear all data could not verify the deletion of ${name}`)
  }
  record.interrupted = false
  writeResetRecord(record)
  clearLocalTelemetryState()
  clearTemporarySessionAssets()
  return {
    databaseReset: true,
    cleanupFailures: await runCleanupSteps(record, {
      clearPasswordVault: options.clearPasswordVault,
    }),
  }
}
