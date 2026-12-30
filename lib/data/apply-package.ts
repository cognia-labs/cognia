/**
 * Applies a `BackupPackageV3` archive to the local Dexie database under one of
 * three merge strategies (`skip`, `overwrite`, or `duplicate`).
 * Built-in rows (`isBuiltIn === true`) are never overwritten regardless of
 * strategy because they are managed by the built-in seed.
 */
import { preservePersonalMarkMetadata } from "@cognia/plugin-contract/types/execution/acting-identity"

import {
  applyAuthoredContent,
  authoredContentTable,
  AUTHORED_CONTENT_TABLES,
  remapAuthoredReferences,
  renewRestoreTransactionZone,
  type AuthoredIdMaps,
} from "./authored-content"
import { restoreConversationSettings } from "./conversation-settings-backup"
// Which tables carry account-sync field clocks: the catalog's list, which
// `lib/account-sync/data/tables.test.ts` pins to the per-field policy. The
// account-sync module itself sits above the data layer.
import { aliasesFollowHost } from "@/lib/ai/routing/alias-authority"
import { ACCOUNT_SYNC_TABLES, type CoreTableName } from "@/lib/data-governance/table-catalog"
import { adoptRowStorage, replacePluginStorage } from "@/lib/db/plugin-storage"
import { recordTombstones } from "@/lib/db/tombstones"
import { announceRestoredRows } from "@/lib/sync/restored-rows"
import type {
  AppSettings,
  Character,
  ChatSession,
  McpServer,
  Skill,
  SkillResource,
  StoredMessage,
  SystemPromptPreset,
  Team,
} from "@cognia/agent-config-types"
import type { WorkspaceApproval } from "@cognia/plugin-contract/lib/db/workspace-approvals"
import type { ChatTemplateRow } from "@/lib/db/chat-templates"
import type { DocumentTemplateRow } from "@/lib/db/document-templates"
import type {
  LibraryFolder,
  LibraryItemRow,
  LibrarySmartCollection,
} from "@/lib/db/files-library-types"
import type { BotDefinitionRow, BotInstallationRow } from "@/lib/db/bot-types"
import type {
  SiteProjectRow,
  SiteResourceRow,
  SiteVersionRow,
} from "@cognia/plugin-contract/types/sites"
import { casesMissingAssets, reconcileAssetReferences } from "@/lib/db/eval-datasets"
import type { EvalCase, EvalDataset } from "@cognia/plugin-contract/types/eval/eval"
import type { EvalDatasetVersion } from "@cognia/eval-core/domain/version"
import type { TraceAnnotationRow } from "@/lib/db/trace-annotations"
import type { Goal } from "@cognia/plugin-contract/types/goal"
import type { Loop } from "@/types/loop"
import type { AgentPlan } from "@cognia/plugin-contract/types/agent/plan"
import type { WorkflowApp } from "@/types/workflow/app"
import {
  deepStripSecrets,
  stripSettingsRowSecrets,
  withoutDeviceConsent,
} from "@/lib/settings/profile-transfer"
import { invalidateStorageStatsCache } from "@/lib/storage/storage-manager"
import {
  carriesPetAppearance,
  collectPetAssetSources,
  emptyPetAppearanceRestore,
  finishPetAppearanceRestore,
  loadPetAssetsBackupPort,
  restorePetAssetBatch,
} from "./pet-assets-restore"
import { invalidateBuiltInSeedState } from "@/lib/db/seed"
import { invalidateResidentCorpus } from "@/lib/chat/search/engine"
import type { MediaGenerationJobRow } from "@/lib/ai/media/video-jobs/types"
import { remapVideoJobSession } from "@/lib/db/media-generation-jobs"
import { applyCogsetBackup } from "./apply-cogsets"
import { applyPromptOverrideBackup } from "./prompt-overrides-backup"
import { restoreWallpaperAssets } from "./wallpaper-assets-backup"
import { parseInstallOriginRecord } from "@/lib/plugin/origin/install-origin"
import { reconcileLibraryPins } from "@/lib/db/files-library-items"
import type { DBScheduledTask } from "@/lib/db/scheduled-task-types"
import { upgradeTaskPayload } from "@/lib/db/environment-ownership-upgrade"
import { assertSchedulesReplaceable } from "@/lib/scheduler/pending-starts"
import { reconcileManualCharges, withoutHostPlacement } from "@/lib/scheduler/runtime-policy"
import { initialTaskRevisions } from "@/lib/scheduler/task-revision"
import type { PetCharacterBinding } from "@cognia/plugin-contract/types/pet/index"
import { PET_STATE_ID } from "@cognia/plugin-contract/types/pet/index"
import type { PetModelRow } from "@/lib/db/pet-models"
import type { TemplateDefinitionRow, TemplatePackageRow } from "@/lib/db/template-platform"
import type { TemplateInstanceRecord } from "@/lib/templates/repository"
import type { BrowserRecordingRow } from "@/lib/db/browser-recordings"
import {
  getDb,
  type CogniaDB,
  type DatabaseScopeSnapshot,
  type SessionStateRow,
  type TtsProviderKeyRow,
} from "@/lib/db/schema"
import type { ArtifactPublication } from "@/types/artifact/publication"
import type { ArtifactAppDataRow, ArtifactAppDataSnapshot } from "@/types/artifact-app/install"
import { contextCommentRowFromCanvas } from "@/lib/db/context-comments"
import type {
  PluginAnalyticsRow,
  PluginPermissionRow,
  PluginReviewRow,
  PluginRow,
} from "@/lib/db/plugin-types"
import type {
  Twin,
  TwinChunk,
  TwinDraft,
  TwinJob,
  TwinProfile,
  TwinSource,
} from "@cognia/plugin-contract/types/twin/index"
import { computeBeliefInputs } from "@cognia/memory/lifecycle/belief"
import {
  isMemoryRevisionReason,
  isMemorySourceChannel,
  isProjectMemoryKind,
  type Memory,
} from "@cognia/plugin-contract/types/memory/memory"
import {
  MEMORY_EVIDENCE_KINDS,
  MEMORY_JOB_KINDS,
  isMemoryValidationStrategy,
  type MemoryAuditAction,
  type MemoryAuditEvent,
  type MemoryEvidence,
  type MemoryJob,
  type MemoryJobCheckpoint,
} from "@cognia/memory/types/governance"
import { hasNoLeakingPii, redactText } from "@cognia/redact"
import {
  emptySummary,
  type BackupPackageV3,
  type ImportOptions,
  type ImportSummary,
  type LocalStorageImportReport,
  type SyncProjectionReport,
} from "./types"
import { browserSnapshotStorage, SNAPSHOT_MODULES } from "./snapshots/registry"
import { readAllSnapshots, restoreFromPreSnap, writeAllSnapshots } from "./snapshots/helpers"
import type { LocalStorageSnapshot, SnapshotEnv, SnapshotStorage } from "./snapshots/types"
import { projectMcpToAllAgents } from "./sync-projection"
import {
  importProfiles as validateProfilesImport,
  PROFILE_STORE_SCHEMA_VERSION,
} from "@cognia/provider-types"
import { DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS } from "@/lib/telemetry/events/settings"
import { isEmptySecretSet, splitSettingsSecrets } from "@/lib/settings/provider-secret-split"
import {
  PROVIDER_SECRETS_REF_FIELD,
  type ProviderSecretsRef,
} from "@/lib/settings/provider-secret-store"
import { withRestoredProviderSecrets } from "@/lib/db/settings"
import type {
  RetrievalEncryptedContentRow,
  RetrievalProfileRow,
  RetrievalTombstoneRow,
} from "@/lib/db/retrieval-control-types"
import { importPortableRetrievalKeys, type PortableImportStore } from "./retrieval-key-backup"

import {
  prepareSessionAssetBackup,
  restoreSessionAssetBackup,
  prepareMessageMediaBackup,
  prepareLibraryAssets,
  restoreLibraryAssets,
  type MessageMediaBackupRow,
  type SessionAssetSourceChunk,
} from "./session-assets-backup"

import { collectMessageMediaHashes, messageMediaRefRows } from "@/lib/db/message-media-refs"
import {
  collectReleasedTwinSourceOriginals,
  isTwinSourceOriginalKey,
  reconcileTwinSourceOriginals,
} from "@/lib/db/twin-source-originals"
import { newRowId } from "@/lib/db/row-id"
import { withBackupLock } from "./backup-write-lock"
import { planPackageCopies, remapToCopies, type RestoreCopies } from "./restore-copies"
import { asPartialRestore, captureRestoreTarget } from "./restore-target"
import { putMessageMedia } from "@/lib/db/message-media"

interface BuiltInRow {
  id: string
  isBuiltIn?: boolean
}

/** Optional knobs primarily used by tests so we can inject a stub
 * `localStorage` and bypass the Tauri `syncToAgent` projection. */
export interface ApplyBackupExtras {
  /** Authenticated v4 binary records, kept outside the JSON preview payload. */
  attachmentSources?: ReadonlyMap<string, Blob>
  previewSources?: ReadonlyMap<string, Blob>
  /** Authenticated `petAssetChunks` bytes indexed by content hash for post-commit pet appearance restore. */
  petAssetSources?: ReadonlyMap<string, Blob>
  /** Override the `localStorage` shim. Defaults to `browserSnapshotStorage()`
   * (which itself returns `null` outside the browser). */
  storage?: SnapshotStorage | null
  /** Forwarded to snapshot warning calls. */
  warn?: SnapshotEnv["warn"]
  /** Stub the Tauri-only `syncToAgent` projection step. When omitted, the
   * built-in `projectMcpToAllAgents` is used. */
  projectMcp?: () => Promise<SyncProjectionReport[]>
  /** Test/runtime seam for the native keyring or Browser Vault. */
  profileDekStore?: PortableImportStore
  /** Optional pinned database scope from preview time; aborts if the target database switched. */
  expectedScope?: DatabaseScopeSnapshot
  /**
   * The package's settings row holds only the fields one domain owns. They are
   * merged into the local row, which keeps every other field, the default
   * model and provider among them.
   */
  settingsFieldsOnly?: boolean
}

/**
 * Apply the package to local storage under the chosen merge strategy. Wraps
 * every write in a single Dexie transaction so a partial failure rolls back.
 *
 * Five-stage flow:
 *   1) capture pre-import `localStorage` snapshot (so we can roll back if
 *      anything past the Dexie commit fails);
 *   2) Dexie transaction — own atomicity is delegated to Dexie;
 *   3) write `localStorageSnapshots` payload via the snapshot registry;
 *   4) Tauri-only — re-project MCP servers to each writable agent's config
 *      file via `syncToAgent`;
 *   5) on any post-(2) failure, restore (1) and rethrow.
 */
/**
 * Apply a single section slice inside an enclosing streaming restore lock
 * (`applyBackupStreamPackage`). Reuses all validation, redaction, and merge
 * semantics of `applyBackupPackage` without acquiring a nested backup lock or
 * running post-restore cache/MCP finalizers on every chunk.
 */
export async function applyBackupSectionSlice(
  db: CogniaDB,
  pkg: BackupPackageV3,
  opts: ImportOptions,
  extras: ApplyBackupExtras = {},
  plan: SectionSlicePlan = {}
): Promise<AppliedBackupPackage> {
  return applyBackupPackageLocked(
    db,
    pkg,
    opts,
    {
      ...extras,
      storage: extras.storage ?? null,
      projectMcp: extras.projectMcp ?? (async () => []),
    },
    plan,
    // The stream writes pet appearance files as they arrive and settles them
    // after its last slice.
    false
  )
}

/** What a streamed restore decided before its slices apply. */
export interface SectionSlicePlan {
  /** The rows the whole restore copies; a package on its own plans them itself. */
  copies?: RestoreCopies
  relations?: ReturnType<typeof createRestoreRelations>
  /**
   * The id every session in the package gets in this restore. A stream
   * applies authored content (projects reference their sessions) before it
   * reaches the sessions, so it decides the ids up front.
   */
  sessionMapping?: ReadonlyMap<string, string>
  /** Authored ID remappings produced by an earlier authored slice in v4 streaming. */
  authoredMaps?: AuthoredIdMaps
  /** Source session IDs skipped due to local sync tombstones so children are also skipped. */
  skippedSessionIds?: ReadonlySet<string>
}

/** Shared by all slices of one import. Keep IDs only, never entire case payloads. */
export function createRestoreRelations() {
  return {
    siteIds: new Map<string, string>(),
    datasetIds: new Map<string, string>(),
    caseIds: new Map<string, string>(),
    skippedCases: new Set<string>(),
  }
}

export interface DeferredMessageRefPatch {
  messageId: string
  field: "branchOwnerId" | "replyTo"
  originalId: string
}

/**
 * Remap message-level branch and reply references (`branchOwnerId`, `replyTo.messageId`)
 * after duplicate conflict resolution assigns fresh message IDs.
 */
export function remapMessageMetadataIds(
  metadata: Record<string, unknown> | undefined,
  messageIdMap: ReadonlyMap<string, string>,
  writtenMessageId: string,
  deferredPatches?: DeferredMessageRefPatch[]
): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== "object") return metadata
  let next: Record<string, unknown> | undefined
  const branchOwnerId = metadata.branchOwnerId
  if (typeof branchOwnerId === "string" && branchOwnerId) {
    const mapped = messageIdMap.get(branchOwnerId)
    if (mapped && mapped !== branchOwnerId) {
      next = { ...(next ?? metadata), branchOwnerId: mapped }
    } else if (!mapped && deferredPatches) {
      deferredPatches.push({
        messageId: writtenMessageId,
        field: "branchOwnerId",
        originalId: branchOwnerId,
      })
    }
  }
  const replyTo = metadata.replyTo
  if (replyTo && typeof replyTo === "object" && !Array.isArray(replyTo)) {
    const replyRecord = replyTo as Record<string, unknown>
    const replyMessageId = replyRecord.messageId
    if (typeof replyMessageId === "string" && replyMessageId) {
      const mapped = messageIdMap.get(replyMessageId)
      if (mapped && mapped !== replyMessageId) {
        next = {
          ...(next ?? metadata),
          replyTo: { ...replyRecord, messageId: mapped },
        }
      } else if (!mapped && deferredPatches) {
        deferredPatches.push({
          messageId: writtenMessageId,
          field: "replyTo",
          originalId: replyMessageId,
        })
      }
    }
  }
  return next ?? metadata
}

/**
 * Remap session-level parent and message references (`parentSessionId`,
 * `activeBranchByGroup`, `branchedFromMessageId`, `asidePinnedParentMessageIds`,
 * `asideContextCursor.parentMessageId`) using the restored ID maps.
 */
export function remapSessionGraphReferences(
  session: ChatSession,
  sessionMapping: ReadonlyMap<string, string>,
  messageIdMap: ReadonlyMap<string, string>
): { session: ChatSession; changed: boolean } {
  let changed = false
  let next: ChatSession = session

  if (session.parentSessionId) {
    const mappedParent = sessionMapping.get(session.parentSessionId)
    if (mappedParent && mappedParent !== session.parentSessionId) {
      next = { ...next, parentSessionId: mappedParent }
      changed = true
    }
  }
  if (session.activeBranchByGroup && typeof session.activeBranchByGroup === "object") {
    let branchChanged = false
    const remapped: Record<string, string> = {}
    for (const [groupId, msgId] of Object.entries(session.activeBranchByGroup)) {
      const mapped = messageIdMap.get(msgId)
      if (mapped && mapped !== msgId) {
        remapped[groupId] = mapped
        branchChanged = true
      } else {
        remapped[groupId] = msgId
      }
    }
    if (branchChanged) {
      next = { ...next, activeBranchByGroup: remapped }
      changed = true
    }
  }
  if (session.branchedFromMessageId) {
    const mapped = messageIdMap.get(session.branchedFromMessageId)
    if (mapped && mapped !== session.branchedFromMessageId) {
      next = { ...next, branchedFromMessageId: mapped }
      changed = true
    }
  }
  if (
    Array.isArray(session.asidePinnedParentMessageIds) &&
    session.asidePinnedParentMessageIds.length > 0
  ) {
    let pinsChanged = false
    const remappedPins = session.asidePinnedParentMessageIds.map((id) => {
      const mapped = messageIdMap.get(id)
      if (mapped && mapped !== id) {
        pinsChanged = true
        return mapped
      }
      return id
    })
    if (pinsChanged) {
      next = { ...next, asidePinnedParentMessageIds: remappedPins }
      changed = true
    }
  }
  if (
    session.asideContextCursor &&
    typeof session.asideContextCursor === "object" &&
    typeof session.asideContextCursor.parentMessageId === "string"
  ) {
    const mapped = messageIdMap.get(session.asideContextCursor.parentMessageId)
    if (mapped && mapped !== session.asideContextCursor.parentMessageId) {
      next = {
        ...next,
        asideContextCursor: { ...session.asideContextCursor, parentMessageId: mapped },
      }
      changed = true
    }
  }
  return { session: next, changed }
}

/**
 * Finalize deferred message-reference patches and session branch/parent pointers
 * after all messages for a restore have been written.
 */
export async function finalizeRestoredMessageAndSessionRefs(args: {
  db: CogniaDB
  restoredSessionIds: ReadonlySet<string>
  sessionMapping: ReadonlyMap<string, string>
  messageIdMap: ReadonlyMap<string, string>
  deferredMessagePatches: readonly DeferredMessageRefPatch[]
}): Promise<void> {
  const { db, restoredSessionIds, sessionMapping, messageIdMap, deferredMessagePatches } = args

  if (deferredMessagePatches.length > 0 && messageIdMap.size > 0) {
    const patchesByMessage = new Map<string, DeferredMessageRefPatch[]>()
    for (const patch of deferredMessagePatches) {
      if (!messageIdMap.has(patch.originalId)) continue
      const list = patchesByMessage.get(patch.messageId) ?? []
      list.push(patch)
      patchesByMessage.set(patch.messageId, list)
    }
    if (patchesByMessage.size > 0) {
      const ids = [...patchesByMessage.keys()]
      const existing = await db.messages.bulkGet(ids)
      const updates: StoredMessage[] = []
      for (let i = 0; i < ids.length; i += 1) {
        const row = existing[i]
        if (!row) continue
        const nextMeta = remapMessageMetadataIds(row.metadata, messageIdMap, row.id)
        if (nextMeta !== row.metadata) {
          updates.push({ ...row, metadata: nextMeta })
        }
      }
      if (updates.length > 0) await db.messages.bulkPut(updates)
    }
  }

  if (restoredSessionIds.size > 0 && (messageIdMap.size > 0 || sessionMapping.size > 0)) {
    const ids = [...restoredSessionIds]
    const existing = await db.sessions.bulkGet(ids)
    const updates: ChatSession[] = []
    for (const row of existing) {
      if (!row) continue
      const { session: remapped, changed } = remapSessionGraphReferences(
        row,
        sessionMapping,
        messageIdMap
      )
      if (changed) updates.push(remapped)
    }
    if (updates.length > 0) await db.sessions.bulkPut(updates)
  }
}

/** A restored package: its counts, and the ids its authored rows were given. */
export interface AppliedBackupPackage {
  summary: ImportSummary
  authoredMaps: AuthoredIdMaps
}

export function mergeImportSummary(target: ImportSummary, part: ImportSummary): void {
  for (const [k, v] of Object.entries(part.added)) target.added[k] = (target.added[k] ?? 0) + v
  for (const [k, v] of Object.entries(part.overwritten))
    target.overwritten[k] = (target.overwritten[k] ?? 0) + v
  for (const [k, v] of Object.entries(part.skipped))
    target.skipped[k] = (target.skipped[k] ?? 0) + v
  for (const [k, v] of Object.entries(part.builtInsSkipped))
    target.builtInsSkipped[k] = (target.builtInsSkipped[k] ?? 0) + v
  if (part.localStorage) target.localStorage = part.localStorage
  if (part.syncResults?.length) target.syncResults = part.syncResults
  if (part.restoredRetrievalKeyProfiles?.length) {
    target.restoredRetrievalKeyProfiles = [
      ...new Set([
        ...(target.restoredRetrievalKeyProfiles ?? []),
        ...part.restoredRetrievalKeyProfiles,
      ]),
    ]
  }
}

export async function applyBackupPackage(
  pkg: BackupPackageV3,
  opts: ImportOptions,
  extras: ApplyBackupExtras = {}
): Promise<ImportSummary> {
  const scope = extras.expectedScope ?? captureRestoreTarget()
  scope.assertActive()
  const db = getDb()
  const applied = await withBackupLock(`db-op:${db.name}`, () => {
    scope.assertActive()
    return applyBackupPackageLocked(db, pkg, opts, { ...extras, expectedScope: scope }, {}, true)
  })
  return applied.summary
}

async function applyBackupPackageLocked(
  db: CogniaDB,
  pkg: BackupPackageV3,
  opts: ImportOptions,
  extras: ApplyBackupExtras,
  plan: SectionSlicePlan,
  wholePackage: boolean
): Promise<AppliedBackupPackage> {
  const assertTarget = () => extras.expectedScope?.assertActive()
  const summary = emptySummary()
  const env = { ...pkg.payload }
  const attachmentBackup = opts.includeSessions
    ? await prepareSessionAssetBackup(
        env.sessionAssets,
        env.sessionAssetSourceChunks,
        new Set((env.sessions ?? []).map((session) => session.id)),
        extras.attachmentSources
      )
    : undefined
  // Files page (ADR-0200): what it keeps or owns rides the media section too.
  const libraryAssets = prepareLibraryAssets(env.libraryAssets)
  const libraryMediaHashes = new Set<string>([
    ...(env.libraryItems ?? []).flatMap((item) => (item?.mediaHash ? [item.mediaHash] : [])),
    ...libraryAssets.map((asset) => `original:${asset.contentHash}`),
  ])
  // Digital Twin sources' kept originals ride the media section as well.
  const twinOriginalHashes = new Set<string>(
    (env.twinSources ?? []).flatMap((source) =>
      source?.original && isTwinSourceOriginalKey(source.original) ? [source.original.mediaKey] : []
    )
  )
  const allowedMedia = new Set<string>([
    ...(opts.includeSessions
      ? (env.messages ?? []).flatMap((message) => collectMessageMediaHashes(message.parts))
      : []),
    ...libraryMediaHashes,
    ...twinOriginalHashes,
  ])
  // With transcripts the package's media must all be accounted for, exactly
  // as before Files existed; without them only the Files media is taken.
  const selectedMedia = opts.includeSessions
    ? { rows: env.messageMedia, chunks: env.messageMediaChunks, sources: extras.previewSources }
    : selectMediaBackup(
        env.messageMedia,
        env.messageMediaChunks,
        extras.previewSources,
        allowedMedia
      )
  const previewMedia =
    allowedMedia.size > 0
      ? await prepareMessageMediaBackup(
          selectedMedia.rows,
          selectedMedia.chunks,
          allowedMedia,
          selectedMedia.sources
        )
      : []
  const importedProfiles = env.providerProfileStore
    ? validateProfilesImport(env.providerProfileStore)
    : undefined
  // Wallpaper binary blobs live in their own IndexedDB (`cognia-wallpapers`)
  // or Tauri disk directory, outside the Dexie transaction below. Restore them
  // first so settings.wallpapers sources reconcile cleanly across platforms.
  assertTarget()
  const restoredWallpaperAssets =
    env.wallpaperAssets && env.wallpaperAssets.length > 0
      ? await restoreWallpaperAssets(
          env.wallpaperAssets,
          env.settings?.wallpapers ?? (await db.settings.get("singleton"))?.wallpapers
        )
      : { restoredCount: 0 }
  if (importedProfiles && !importedProfiles.ok) {
    throw new Error(`provider profile import failed: ${importedProfiles.errors.join("; ")}`)
  }
  const retrievalProfiles = (env.retrievalProfiles ?? []).map(validateRetrievalProfileRow)
  const retrievalEncryptedContent = (env.retrievalEncryptedContent ?? []).flatMap((row) =>
    row.kind === "lexical_segment" ? [] : [validateRetrievalEncryptedContentRow(row)]
  )
  const retrievalTombstones = (env.retrievalTombstones ?? []).map(validateRetrievalTombstoneRow)
  // A tombstone is a deletion record: any memory row the package still carries
  // under a tombstoned id is a resurrected copy, not data. Drop it (and its
  // evidence) before the bundle merge so the tombstone always wins.
  const tombstonedMemoryIds = new Set(
    retrievalTombstones.filter((row) => row.entityType === "memory").map((row) => row.entityId)
  )
  const tombstonedEntityKeys = new Set(
    retrievalTombstones.map((row) => `${row.entityType}:${row.entityId}`)
  )
  const importableMemoryEvidence = (env.memoryEvidence ?? []).filter(
    (row) => !row.memoryId || !tombstonedMemoryIds.has(row.memoryId)
  )
  const importableRetrievalContent = retrievalEncryptedContent.filter(
    (row) => !tombstonedEntityKeys.has(`${row.entityType}:${row.entityId}`)
  )
  assertTarget()
  summary.restoredRetrievalKeyProfiles = await importPortableRetrievalKeys(
    env.retrievalProfileDeks,
    opts.retrievalDekPassphrase,
    extras.profileDekStore
  )

  // Stage 1: snapshot localStorage face *before* Dexie writes so we can
  // roll it back if something blows up after the Dexie commit. Tauri/web
  // both use this same path.
  const storage = extras.storage === undefined ? browserSnapshotStorage() : extras.storage
  const snapshotEnv: SnapshotEnv | null = storage ? { storage, warn: extras.warn } : null
  const preSnap: Record<string, LocalStorageSnapshot> = snapshotEnv
    ? readAllSnapshots(SNAPSHOT_MODULES, snapshotEnv).snapshots
    : {}

  // ADR-0256: provider credentials never enter the restore transaction. With
  // "Include API keys" they are staged in this database's secret blob around it
  // (the backup winning per credential), and the restored row only carries the
  // pointer. Without it, this device keeps the keys of providers that remain.
  const restoredSettings = env.settings
    ? splitSettingsSecrets(withoutProviderSecretsRef(env.settings))
    : null
  let restoredSecretsRef: ProviderSecretsRef | undefined
  const restoredSecrets =
    restoredSettings &&
    opts.includeApiKey &&
    !isEmptySecretSet(restoredSettings.secrets) &&
    !(opts.mergeStrategy === "skip" && (await db.settings.get("singleton")))
      ? restoredSettings.secrets
      : null
  assertTarget()

  // Media keys Twin sources stopped holding during the restore; collected
  // once the restore has committed.
  // The ids authored rows were given, for a streamed restore's later slices.
  let authoredMaps: AuthoredIdMaps = {}
  // Select the array overload before binding a deferred transaction scope.
  const transaction: (
    mode: "rw",
    tables: typeof db.tables,
    scope: () => Promise<void>
  ) => Promise<void> = db.transaction
  const restoreTransaction = transaction.bind(
    db,
    "rw",
    [
      ...AUTHORED_CONTENT_TABLES.map((name) => authoredContentTable(db, name)),
      db.issueCounters,
      db.settings,
      db.characters,
      db.skills,
      db.skillResources,
      db.teams,
      db.promptPresets,
      db.mcpServers,
      db.sessions,
      db.messages,
      db.messageMedia,
      db.messageMediaRefs,
      db.sessionState,
      db.conversationOverrides,
      db.workspaceApprovals,
      db.tts_provider_keys,
      db.artifacts,
      db.artifactVersions,
      db.artifactPublications,
      db.artifactAppData,
      db.artifactAppDataSnapshots,
      db.canvasDocuments,
      db.canvasVersions,
      db.contextComments,
      db.canvasSessions,
      db.a2uiApps,
      db.a2uiTemplates,
      db.a2uiEventHistory,
      db.plugins,
      db.pluginPermissions,
      db.pluginReviews,
      db.pluginAnalytics,
      db.pluginInstallOrigins,
      db.pluginStorage,
      db.pluginCogsets,
      db.pluginCogsetState,
      db.cogpackInstalls,
      db.twins,
      db.twinSources,
      db.twinChunks,
      db.twinProfile,
      db.twinDrafts,
      db.twinJobs,
      db.memories,
      db.memoryEvidence,
      db.memoryJobs,
      db.memoryAuditEvents,
      db.retrievalProfiles,
      db.retrievalEncryptedContent,
      db.retrievalTombstones,
      db.chatTemplates,
      db.documentTemplates,
      db.promptOverrides,
      db.promptOverrideRevisions,
      db.scheduledTasks,
      ...(env.scheduledTasks?.length && opts.mergeStrategy === "overwrite"
        ? [db.scheduledTaskRuns]
        : []),
      db.petState,
      db.petCharacterBindings,
      db.petModels,
      db.templateDefinitions,
      db.templatePackages,
      db.templateInstances,
      db.browserRecordings,
      db.libraryItems,
      db.libraryFolders,
      db.libraryCollections,
      db.botDefinitions,
      db.botInstallations,
      db.siteProjects,
      db.siteVersions,
      db.siteResources,
      db.evalDatasets,
      db.evalCases,
      db.evalAssets,
      db.evalDatasetVersions,
      db.traceAnnotations,
      db.chatGoals,
      db.loops,
      db.agentPlans,
      db.workflowApps,
      db.mediaGenerationJobs,
      db.providerProfiles,
      db.deploymentProfiles,
      db.transportProfiles,
      db.profileStoreMeta,
      db.syncTombstones,
      db.syncFieldClocks,
    ],
    async () => {
      assertTarget()
      const copies = plan.copies ?? (await planPackageCopies(db, env, opts))
      const sessionMapping = new Map<string, string>(plan.sessionMapping)
      const skippedSessionIds = new Set<string>(plan.skippedSessionIds)
      const checkSessionTombstones = opts.mergeStrategy === "skip" && !opts.restoreDeleted
      if (opts.includeSessions && env.sessions?.length) {
        for (let i = 0; i < env.sessions.length; i += IMPORT_BATCH_SIZE) {
          const batch = env.sessions.slice(i, i + IMPORT_BATCH_SIZE)
          const existingRows = await db.sessions.bulkGet(batch.map((session) => session.id))
          const clockRows = checkSessionTombstones
            ? await db.syncFieldClocks.bulkGet(
                batch.map((session) => ["sessions", session.id] as [string, string])
              )
            : undefined
          for (let j = 0; j < batch.length; j += 1) {
            const session = batch[j]!
            const existing = existingRows[j]
            if (!existing && clockRows?.[j]?.tombstone !== undefined) {
              // Parent session is tombstoned locally and will be skipped under
              // `skip`: do not map it so child messages/state/assets/goals skip too.
              skippedSessionIds.add(session.id)
              sessionMapping.delete(session.id)
              continue
            }
            if (sessionMapping.has(session.id)) continue
            sessionMapping.set(
              session.id,
              copies.copyOf("sessions", session.id) ??
                (existing && opts.mergeStrategy === "duplicate" ? newRowId("s") : session.id)
            )
          }
        }
      }
      authoredMaps = await applyAuthoredContent(
        db,
        env,
        opts,
        newRowId,
        (name, rows) =>
          applyCollection({
            rows,
            table: authoredContentTable(db, name),
            kind: name,
            opts,
            summary,
            idPrefix: name,
            syncFieldClocks: db.syncFieldClocks,
          }),
        sessionMapping
      )
      if (plan.authoredMaps) {
        for (const [tableName, prevMap] of Object.entries(plan.authoredMaps)) {
          if (!prevMap || prevMap.size === 0) continue
          const key = tableName as keyof AuthoredIdMaps
          const currentMap = authoredMaps[key]
          if (!currentMap || currentMap.size === 0) {
            authoredMaps[key] = new Map(prevMap)
          } else {
            const merged = new Map(prevMap)
            for (const [from, to] of currentMap) merged.set(from, to)
            authoredMaps[key] = merged
          }
        }
      }
      // Reuse the same authored-id plan across ALL project/authored-scoped portable domains.
      // Session-scoped tables below (`chatGoals`, `loops`, `agentPlans`, `libraryItems`,
      // `mediaGenerationJobs`) filter/remap `sessionId` explicitly against `skippedSessionIds`
      // and `sessionMapping`, so exclude `sessions` from generic authored remapping for them.
      const authoredMapsWithoutSessions: AuthoredIdMaps = {
        ...authoredMaps,
        sessions: undefined,
      }
      for (const name of [
        "sessions",
        "memories",
        "memoryJobs",
        "characters",
        "skills",
        "contextComments",
        "scheduledTasks",
        "artifacts",
        "artifactVersions",
        "canvasDocuments",
        "canvasVersions",
        "canvasComments",
        "canvasSessions",
        "templateInstances",
        "siteProjects",
        "traceAnnotations",
      ] as const) {
        if (env[name])
          (env as Record<string, unknown>)[name] = remapAuthoredReferences(env[name], authoredMaps)
      }
      for (const name of [
        "chatGoals",
        "agentPlans",
        "loops",
        "libraryItems",
        "mediaGenerationJobs",
      ] as const) {
        if (env[name])
          (env as Record<string, unknown>)[name] = remapAuthoredReferences(
            env[name],
            authoredMapsWithoutSessions
          )
      }
      if (opts.mergeStrategy === "duplicate") {
        const target = env as Record<string, unknown>
        for (const [section, rows] of Object.entries(env)) {
          if (Array.isArray(rows))
            target[section] = remapToCopies(section, rows, copies, authoredMaps)
        }
        if (env.petState) {
          env.petState = remapToCopies("petState", [env.petState], copies, authoredMaps)[0]
        }
      }
      // Every section below starts by renewing the transaction's zone:
      // `renewRestoreTransactionZone` says why a sparse package needs it.
      await renewRestoreTransactionZone()
      // --- settings (singleton) -------------------------------------------
      if (env.settings && restoredSettings) {
        const existing = await db.settings.get("singleton")
        const baseIncoming = (
          opts.includeApiKey
            ? {
                ...restoredSettings.publicRow,
                ...(restoredSecretsRef ? { [PROVIDER_SECRETS_REF_FIELD]: restoredSecretsRef } : {}),
                id: "singleton",
              }
            : {
                ...(stripSettingsRowSecrets(restoredSettings.publicRow) as AppSettings),
                id: "singleton",
              }
        ) as AppSettings
        const incomingRaw: AppSettings = restoredWallpaperAssets.updatedWallpapers
          ? { ...baseIncoming, wallpapers: restoredWallpaperAssets.updatedWallpapers }
          : baseIncoming
        const incomingWithoutConsent = withoutDeviceConsent(incomingRaw)
        // A paired Host owns the aliases of this device, and keeps them.
        if (aliasesFollowHost(existing)) delete incomingWithoutConsent.modelMappings
        if (extras.settingsFieldsOnly && !(existing && opts.mergeStrategy === "skip")) {
          await db.settings.put({ ...existing, ...incomingWithoutConsent } as AppSettings)
          incrementCounter(existing ? summary.overwritten : summary.added, "settings")
        } else if (!existing) {
          await db.settings.put({
            ...incomingWithoutConsent,
            telemetryEnabled: false,
            behaviorTelemetry: {
              ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
              destinations: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.destinations },
              categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories },
            },
          } as AppSettings)
          incrementCounter(summary.added, "settings")
        } else if (opts.mergeStrategy === "skip") {
          incrementCounter(summary.skipped, "settings")
        } else {
          // Treat (defaultModel, defaultProvider) as an atomic pair owned by the restored
          // snapshot: JSON omits undefined keys, so shallow-merging over `existing` would
          // otherwise marry the backup's defaultModel with the target machine's old defaultProvider.
          const {
            defaultModel: _existingDefaultModel,
            defaultProvider: _existingDefaultProvider,
            ...existingWithoutDefaultModelPair
          } = existing
          await db.settings.put({
            ...existingWithoutDefaultModelPair,
            ...incomingWithoutConsent,
          } as AppSettings)
          incrementCounter(summary.overwritten, "settings")
        }
      } else if (restoredWallpaperAssets.updatedWallpapers) {
        const existing = await db.settings.get("singleton")
        if (existing) {
          await db.settings.put({
            ...existing,
            wallpapers: restoredWallpaperAssets.updatedWallpapers,
          })
        }
      }
      if (restoredWallpaperAssets.restoredCount > 0) {
        incrementCounter(summary.added, "wallpaperAssets")
      }

      await renewRestoreTransactionZone()
      // --- characters / skills / teams (skip built-ins) -------------------
      await applyCollection<Character>({
        rows: env.characters,
        table: db.characters,
        duplicateIds: copies.ids("characters"),
        kind: "characters",
        opts,
        summary,
        idPrefix: "char",
        syncFieldClocks: db.syncFieldClocks,
      })
      await applyCollection<Skill>({
        rows: env.skills,
        table: db.skills,
        duplicateIds: copies.ids("skills"),
        kind: "skills",
        opts,
        summary,
        idPrefix: "skill",
        syncFieldClocks: db.syncFieldClocks,
      })
      // A resource needs its skill: one the package does not carry, or one kept
      // deleted under `skip`, would leave a resource nothing lists or removes.
      const skillIds = new Set(
        await db.skills
          .where("id")
          .anyOf([...new Set(env.skillResources?.map((row) => row.skillId))])
          .primaryKeys()
      )
      const ownedResources = env.skillResources?.filter((row) => skillIds.has(row.skillId))
      const orphans = (env.skillResources?.length ?? 0) - (ownedResources?.length ?? 0)
      if (orphans > 0) incrementCounterBy(summary.skipped, "skillResources", orphans)
      await applyCollection<SkillResource>({
        rows: ownedResources,
        table: db.skillResources,
        kind: "skillResources",
        opts,
        summary,
        idPrefix: "res",
        respectBuiltIn: false,
      })
      await applyCollection<Team>({
        rows: env.teams,
        table: db.teams,
        duplicateIds: copies.ids("teams"),
        kind: "teams",
        opts,
        summary,
        idPrefix: "team",
      })
      // Keyed on `id` like every ordinary collection, and with no built-in
      // concept to respect: a chat template is always something the user
      // wrote. "duplicate" therefore does the useful thing here and mints a
      // fresh id, so importing a colleague's export next to your own keeps
      // both copies instead of silently picking one.
      await applyCollection<ChatTemplateRow>({
        rows: env.chatTemplates,
        table: db.chatTemplates,
        kind: "chatTemplates",
        opts,
        summary,
        idPrefix: "tpl",
        respectBuiltIn: false,
        syncFieldClocks: db.syncFieldClocks,
      })
      // Same reasoning as chat templates: always something the user saved, so
      // "duplicate" mints a fresh id and keeps both copies.
      await applyCollection<DocumentTemplateRow>({
        rows: env.documentTemplates,
        table: db.documentTemplates,
        kind: "documentTemplates",
        opts,
        summary,
        idPrefix: "dtpl",
        respectBuiltIn: false,
      })
      // Prompt overrides restore as binding + revisions units on their
      // natural (prompt, scope, target) key; see `prompt-overrides-backup.ts`.
      await applyPromptOverrideBackup({
        db,
        bindings: env.promptOverrides,
        revisions: env.promptOverrideRevisions,
        opts,
        summary,
      })
      await renewRestoreTransactionZone()
      // --- the desktop pet (one state row + its appearance) ---------------
      //
      // `petState` (ADR-0273) is a singleton with nothing to merge: which
      // Character is the pet, its conversation id and its do-not-disturb
      // timer. No local row is the common case (a fresh machine, or one that
      // never set up a pet) and the incoming row is simply adopted; otherwise
      // the newer `updatedAt` wins, same as every other singleton here.
      if (env.petState) {
        const incoming = { ...env.petState, id: PET_STATE_ID }
        const existing = await db.petState.get(PET_STATE_ID)
        if (!existing) {
          await db.petState.put(incoming)
          incrementCounter(summary.added, "petState")
        } else if (opts.mergeStrategy === "skip" || incoming.updatedAt < existing.updatedAt) {
          incrementCounter(summary.skipped, "petState")
        } else {
          await db.petState.put({ ...existing, ...incoming })
          incrementCounter(summary.overwritten, "petState")
        }
      }
      await applyKeyedCollection<PetCharacterBinding>({
        rows: env.petCharacterBindings,
        table: db.petCharacterBindings,
        kind: "petCharacterBindings",
        opts,
        summary,
        keyOf: (row) => row.characterId,
      })
      // Metadata. A stream backup carries the model files in `petAssets`,
      // written after this transaction commits; a package
      // that does not leaves the model listed as missing in the receipt,
      // and `resolveEffectiveSkin` falls back to the SVG skin meanwhile.
      await applyKeyedCollection<PetModelRow>({
        rows: env.petModels,
        table: db.petModels,
        kind: "petModels",
        opts,
        summary,
        keyOf: (row) => row.id,
      })

      // Imported schedules land PAUSED. An archive can be months old, and a
      // restore that silently armed every cron in it would start firing work
      // the moment the import finished, on a machine the user may have just
      // set up. Deliberately not `respectBuiltIn`: there are no built-in
      // schedules, every row is something someone set up.
      await applyCollection<DBScheduledTask>({
        rows: env.scheduledTasks?.map((row) => ({
          ...withoutHostPlacement(row),
          takeBackLedger: undefined,
          ...(row.payload !== undefined && { payload: upgradeTaskPayload(row.payload) }),
          ...initialTaskRevisions(row.type, newRowId("schedule")),
          status: "paused",
          // A stale next-run would make the missed-run sweep try to catch up on
          // everything the archive slept through. Let the scheduler recompute
          // it when the user resumes the task.
          nextRunAt: undefined,
          // Claimed slots and scheduled retries belong to the scheduler that
          // made them on the source machine; replaying them here would run
          // its work again.
          pendingStarts: undefined,
          ...reconcileManualCharges(row),
          expiredFromRevision: undefined,
          alarmActivation: undefined,
          recentRunReceipts: undefined,
          pluginRegistration: undefined,
          pluginSuspension: undefined,
        })),
        table: db.scheduledTasks,
        beforeWrite: (previous) =>
          assertSchedulesReplaceable(previous, db.scheduledTaskRuns, "matching"),
        duplicateIds: copies.ids("scheduledTasks"),
        kind: "scheduledTasks",
        opts,
        summary,
        idPrefix: "task",
        respectBuiltIn: false,
      })
      await applyKeyedCollection<TemplateDefinitionRow>({
        rows: env.templateDefinitions,
        table: db.templateDefinitions,
        kind: "templateDefinitions",
        opts,
        summary,
        keyOf: (row) => row.storageKey,
      })
      await applyKeyedCollection<TemplatePackageRow>({
        rows: env.templatePackages,
        table: db.templatePackages,
        kind: "templatePackages",
        opts,
        summary,
        keyOf: (row) => row.key,
      })
      await applyKeyedCollection<TemplateInstanceRecord>({
        rows: env.templateInstances,
        table: db.templateInstances,
        kind: "templateInstances",
        opts,
        summary,
        keyOf: (row) => row.id,
      })
      // Recorded browser flows are the user's authored scripts, like a chat
      // template: "duplicate" mints a fresh id so an imported flow sits next to
      // the local one of the same id instead of replacing it.
      await applyCollection<BrowserRecordingRow>({
        rows: env.browserRecordings,
        table: db.browserRecordings,
        kind: "browserRecordings",
        opts,
        summary,
        idPrefix: "flow",
        respectBuiltIn: false,
      })

      // Provider Profile Store documents are a referential bundle. A
      // duplicate import cannot safely rename ids without rewriting every
      // reference, so conflicts use the conservative skip behavior while
      // non-conflicting documents are still added.
      if (importedProfiles?.ok) {
        const profileOpts =
          opts.mergeStrategy === "duplicate" ? { ...opts, mergeStrategy: "skip" as const } : opts
        await applyCollection({
          rows: importedProfiles.value.providerProfiles,
          table: db.providerProfiles,
          kind: "providerProfiles",
          opts: profileOpts,
          summary,
          idPrefix: "provider",
          respectBuiltIn: false,
        })
        await applyCollection({
          rows: importedProfiles.value.deploymentProfiles,
          table: db.deploymentProfiles,
          kind: "deploymentProfiles",
          opts: profileOpts,
          summary,
          idPrefix: "deployment",
          respectBuiltIn: false,
        })
        await applyCollection({
          rows: importedProfiles.value.transportProfiles,
          table: db.transportProfiles,
          kind: "transportProfiles",
          opts: profileOpts,
          summary,
          idPrefix: "transport",
          respectBuiltIn: false,
        })
        const currentMeta = await db.profileStoreMeta.get("singleton")
        await db.profileStoreMeta.put({
          id: "singleton",
          profileVersion: (currentMeta?.profileVersion ?? 0) + 1,
          schemaVersion: PROFILE_STORE_SCHEMA_VERSION,
          migratedAt: new Date().toISOString(),
        })
      }

      await renewRestoreTransactionZone()
      // --- presets / MCP servers / trusted workspaces / tts keys ---------
      await applyCollection<SystemPromptPreset>({
        rows: env.promptPresets,
        table: db.promptPresets,
        duplicateIds: copies.ids("promptPresets"),
        kind: "promptPresets",
        opts,
        summary,
        idPrefix: "preset",
        // v12 seeds built-in presets via `seedBuiltInPresets`. Older backups
        // may carry rows with ids that now collide with our built-ins —
        // respect the built-in flag so a stale import doesn't clobber the
        // seed payload.
        respectBuiltIn: true,
        syncFieldClocks: db.syncFieldClocks,
      })
      await applyCollection<McpServer>({
        rows: env.mcpServers,
        table: db.mcpServers,
        duplicateIds: copies.ids("mcpServers"),
        kind: "mcpServers",
        opts,
        summary,
        idPrefix: "mcp",
        respectBuiltIn: false,
      })
      await applyKeyedCollection<WorkspaceApproval>({
        rows: env.workspaceApprovals,
        table: db.workspaceApprovals,
        kind: "workspaceApprovals",
        opts,
        summary,
        keyOf: (r) => r.path,
      })
      await applyKeyedCollection<TtsProviderKeyRow>({
        rows: env.ttsProviderKeys,
        table: db.tts_provider_keys,
        kind: "ttsProviderKeys",
        opts,
        summary,
        keyOf: (r) => r.id,
      })

      await renewRestoreTransactionZone()
      // --- artifacts (always applied) ------------------------------------
      // Versions are applied after their artifacts so a partial failure leaves
      // history without a parent rather than a parent with no history — the
      // first is invisible, the second renders an artifact whose version list
      // silently lost entries.
      await applyCollection({
        rows: env.artifacts,
        table: db.artifacts,
        duplicateIds: copies.ids("artifacts"),
        kind: "artifacts",
        opts,
        summary,
        idPrefix: "art",
        respectBuiltIn: false,
      })
      await applyCollection({
        rows: env.artifactVersions,
        table: db.artifactVersions,
        kind: "artifactVersions",
        opts,
        summary,
        idPrefix: "artver",
        respectBuiltIn: false,
      })
      await applyArtifactApps({
        publications: env.artifactPublications,
        data: env.artifactAppData,
        snapshots: env.artifactAppDataSnapshots,
        copies,
        db,
        opts,
        summary,
      })

      await renewRestoreTransactionZone()
      // --- canvas (always applied) ---------------------------------------
      await applyCollection({
        rows: env.canvasDocuments,
        table: db.canvasDocuments,
        duplicateIds: copies.ids("canvasDocuments"),
        kind: "canvasDocuments",
        opts,
        summary,
        idPrefix: "doc",
        respectBuiltIn: false,
      })
      await applyCollection({
        rows: env.canvasVersions,
        table: db.canvasVersions,
        duplicateIds: copies.ids("canvasVersions"),
        kind: "canvasVersions",
        opts,
        summary,
        idPrefix: "ver",
        respectBuiltIn: false,
      })
      await applyCollection({
        rows:
          env.contextComments ??
          (env.canvasComments &&
            remapToCopies(
              "contextComments",
              env.canvasComments.map(contextCommentRowFromCanvas),
              copies,
              authoredMaps
            )),
        table: db.contextComments,
        duplicateIds: copies.ids("contextComments"),
        kind: env.contextComments ? "contextComments" : "canvasComments",
        opts,
        summary,
        idPrefix: "cmt",
        respectBuiltIn: false,
      })
      await applyCollection({
        rows: env.canvasSessions,
        table: db.canvasSessions,
        kind: "canvasSessions",
        opts,
        summary,
        idPrefix: "csess",
        respectBuiltIn: false,
      })

      await renewRestoreTransactionZone()
      // --- a2ui apps / templates / event history -------------------------
      await applyCollection({
        rows: env.a2uiApps,
        table: db.a2uiApps,
        kind: "a2uiApps",
        opts,
        summary,
        idPrefix: "a2app",
        // built-in apps stay locally seeded — incoming built-ins are skipped
        respectBuiltIn: true,
      })
      await applyCollection({
        rows: env.a2uiTemplates,
        table: db.a2uiTemplates,
        kind: "a2uiTemplates",
        opts,
        summary,
        idPrefix: "a2tpl",
        respectBuiltIn: false,
      })
      await applyCollection({
        rows: env.a2uiEventHistory,
        table: db.a2uiEventHistory,
        kind: "a2uiEventHistory",
        opts,
        summary,
        idPrefix: "a2evt",
        respectBuiltIn: false,
      })

      await renewRestoreTransactionZone()
      // --- plugins (always applied; builtin protected; enabled forced false) ---
      // Plugin rows carry the user's installed catalog. We import them under
      // the same merge logic as characters/skills, with two extras:
      //   • `source === "builtin"` plugins are skipped — they're seeded locally.
      //   • Imported plugins are forced to `enabled: false` so a fresh restore
      //     doesn't silently reactivate a plugin the user might have disabled
      //     for security reasons before the export.
      // Permissions/reviews/analytics follow the parent plugin via
      // `bulkPut` keyed on their composite primary keys — overwrite is the
      // only sensible strategy for derived per-plugin data.
      // Old plugin id → the id it was imported under. Cogsets below read it
      // even when the package carried no plugin rows.
      const importedPluginIds = new Map<string, string>()
      if (env.plugins && env.plugins.length > 0) {
        const incomingPlugins = env.plugins as PluginRow[]
        // A package without `ctx.storage` values came from a host that keeps
        // them elsewhere, which says nothing about the ones kept here.
        const writePlugin = async ({ storage, ...record }: PluginRow) => {
          await adoptRowStorage(db, record.id)
          await db.plugins.put(record)
          if (!storage) return
          const values = Object.entries(storage).filter(([, value]) => typeof value === "string")
          await replacePluginStorage(db, record.id, Object.fromEntries(values))
        }
        for (const row of incomingPlugins) {
          if (row.source === "builtin") {
            incrementCounter(summary.builtInsSkipped, "plugins")
            continue
          }
          const safeRow: PluginRow = { ...row, enabled: false }
          const existing = await db.plugins.get(row.id)
          if (existing && existing.source === "builtin") {
            incrementCounter(summary.builtInsSkipped, "plugins")
            continue
          }
          if (!existing) {
            await writePlugin(safeRow)
            incrementCounter(summary.added, "plugins")
            importedPluginIds.set(row.id, safeRow.id)
            continue
          }
          switch (opts.mergeStrategy) {
            case "skip":
              incrementCounter(summary.skipped, "plugins")
              break
            case "overwrite":
              await writePlugin(safeRow)
              incrementCounter(summary.overwritten, "plugins")
              importedPluginIds.set(row.id, safeRow.id)
              break
            case "duplicate": {
              const copy: PluginRow = { ...safeRow, id: newRowId("plugin") }
              await writePlugin(copy)
              incrementCounter(summary.added, "plugins")
              importedPluginIds.set(row.id, copy.id)
              break
            }
          }
        }

        await announceWrites(db.plugins, [...importedPluginIds.values()])

        // Child rows follow the imported plugin, including a duplicate's fresh
        // id. Skip rows whose owning plugin wasn't imported.
        const remapChildRows = <T extends { pluginId: string }>(rows: T[]): T[] =>
          rows.flatMap((row) => {
            const pluginId = importedPluginIds.get(row.pluginId)
            return pluginId === undefined ? [] : [{ ...row, pluginId }]
          })

        if (env.pluginPermissions && env.pluginPermissions.length > 0) {
          const perms = remapChildRows(env.pluginPermissions as PluginPermissionRow[])
          if (perms.length > 0) {
            await db.pluginPermissions.bulkPut(perms)
            incrementCounterBy(summary.added, "pluginPermissions", perms.length)
          }
        }
        if (env.pluginAnalytics && env.pluginAnalytics.length > 0) {
          const rows = remapChildRows(env.pluginAnalytics as PluginAnalyticsRow[])
          if (rows.length > 0) {
            await db.pluginAnalytics.bulkPut(rows)
            incrementCounterBy(summary.added, "pluginAnalytics", rows.length)
          }
        }
        if (env.pluginReviews && env.pluginReviews.length > 0) {
          const rows = remapChildRows(env.pluginReviews as PluginReviewRow[])
          if (rows.length > 0) {
            await db.pluginReviews.bulkPut(rows)
            incrementCounterBy(summary.added, "pluginReviews", rows.length)
          }
        }
        if (env.pluginInstallOrigins && env.pluginInstallOrigins.length > 0) {
          // A backup can be shared, and a cogpack export later pins what an
          // origin says, so each record gets the same checks as one a paired
          // client forwards. A refused record only means that plugin exports
          // embedded.
          const valid = env.pluginInstallOrigins.flatMap((raw) => {
            try {
              return [parseInstallOriginRecord(raw)]
            } catch {
              incrementCounter(summary.skipped, "pluginInstallOrigins")
              return []
            }
          })
          const rows = remapChildRows(valid)
          if (rows.length > 0) {
            await db.pluginInstallOrigins.bulkPut(rows)
            incrementCounterBy(summary.added, "pluginInstallOrigins", rows.length)
          }
        }
      }

      await renewRestoreTransactionZone()
      // --- cogsets, cogpack imports and cogset state (schema v235) --------
      await applyCogsetBackup({
        db,
        cogsets: env.pluginCogsets,
        cogpackInstalls: env.cogpackInstalls,
        cogsetState: env.pluginCogsetState,
        pluginIdMap: importedPluginIds,
        opts,
        summary,
        newId: newRowId,
      })

      await renewRestoreTransactionZone()
      // --- twin tables (schema v14 / parent registry `twins`) ------------
      await applyCollection<Twin>({
        rows: env.twins,
        table: db.twins,
        duplicateIds: copies.ids("twins"),
        kind: "twins",
        opts,
        summary,
        idPrefix: "twin",
        respectBuiltIn: false,
      })
      await applyCollection<TwinSource>({
        rows: env.twinSources,
        table: db.twinSources,
        duplicateIds: copies.ids("twinSources"),
        kind: "twinSources",
        opts,
        summary,
        idPrefix: "tsrc",
        respectBuiltIn: false,
      })
      await applyCollection<TwinChunk>({
        rows: env.twinChunks,
        table: db.twinChunks,
        duplicateIds: copies.ids("twinChunks"),
        kind: "twinChunks",
        opts,
        summary,
        idPrefix: "tchk",
        respectBuiltIn: false,
      })
      // A profile is 1:1 with its twin, so a copied twin's profile arrives
      // under the copy's id and only a twin restored in place replaces one.
      await applyKeyedCollection<TwinProfile>({
        rows: env.twinProfile,
        table: db.twinProfile,
        kind: "twinProfile",
        opts,
        summary,
        keyOf: (r) => r.id,
      })
      await applyCollection<TwinDraft>({
        rows: env.twinDrafts,
        table: db.twinDrafts,
        duplicateIds: copies.ids("twinDrafts"),
        kind: "twinDrafts",
        opts,
        summary,
        idPrefix: "tdr",
        respectBuiltIn: false,
      })
      await applyCollection<TwinJob>({
        rows: env.twinJobs,
        table: db.twinJobs,
        duplicateIds: copies.ids("twinJobs"),
        kind: "twinJobs",
        opts,
        summary,
        idPrefix: "twj",
        respectBuiltIn: false,
      })

      await renewRestoreTransactionZone()
      // --- learned memory + governance (schema v118) --------------------
      // These tables form one referential bundle. The duplicate strategy
      // remaps every colliding id and then rewrites child references so
      // evidence, durable jobs, and audit history remain connected.
      const importableMemories = (env.memories ?? []).filter(
        (row) => !tombstonedMemoryIds.has(row.id)
      )
      const droppedMemories = (env.memories?.length ?? 0) - importableMemories.length
      if (droppedMemories > 0) {
        summary.skipped["memories"] = (summary.skipped["memories"] ?? 0) + droppedMemories
      }
      const droppedEvidence = (env.memoryEvidence?.length ?? 0) - importableMemoryEvidence.length
      if (droppedEvidence > 0) {
        summary.skipped["memoryEvidence"] =
          (summary.skipped["memoryEvidence"] ?? 0) + droppedEvidence
      }
      await applyMemoryBundle({
        memories: importableMemories,
        evidence: importableMemoryEvidence,
        jobs: env.memoryJobs,
        audits: env.memoryAuditEvents,
        db,
        opts,
        summary,
      })

      // Retrieval profiles are portable configuration. Encrypted canonical
      // rows keep their immutable ids because the AAD binds those ids; a
      // duplicate import therefore uses conservative skip semantics rather
      // than renaming or overwriting ciphertext under a mismatched identity.
      const retrievalOpts =
        opts.mergeStrategy === "duplicate" ? { ...opts, mergeStrategy: "skip" as const } : opts
      await applyCollection<RetrievalProfileRow>({
        rows: retrievalProfiles,
        table: db.retrievalProfiles,
        kind: "retrievalProfiles",
        opts: retrievalOpts,
        summary,
        idPrefix: "retrieval-profile",
        respectBuiltIn: false,
      })
      await applyCollection<RetrievalEncryptedContentRow>({
        rows: importableRetrievalContent,
        table: db.retrievalEncryptedContent,
        kind: "retrievalEncryptedContent",
        opts: retrievalOpts,
        summary,
        idPrefix: "retrieval-content",
        respectBuiltIn: false,
      })
      // Tombstones apply last and unconditionally of the merge strategy: the
      // merge is monotonic (device ack sets union, never intersect) and each
      // applied row purges whatever copy of the entity survived locally —
      // which is the whole point of carrying them.
      await applyRetrievalTombstones({
        rows: retrievalTombstones,
        db,
        summary,
      })

      await renewRestoreTransactionZone()
      // --- sessions + messages + sessionState (off by default) -----------
      // Session ids are parents of both transcript rows and original-source
      // owners (and of kept Files items). Duplicate restore remaps them together.
      if (opts.includeSessions) {
        const restoredSessionIds = new Set<string>()
        const messageIdMap = copies.ids("messages")
        const deferredMessagePatches: DeferredMessageRefPatch[] = []
        if (env.sessions?.length) {
          for (let i = 0; i < env.sessions.length; i += IMPORT_BATCH_SIZE) {
            const batch = env.sessions.slice(i, i + IMPORT_BATCH_SIZE)
            const existingRows = await db.sessions.bulkGet(batch.map((session) => session.id))
            const prepared = batch.map((session, index) => {
              const id = sessionMapping.get(session.id) ?? session.id
              const mappedParent =
                session.parentSessionId && sessionMapping.has(session.parentSessionId)
                  ? sessionMapping.get(session.parentSessionId)!
                  : session.parentSessionId
              const row = {
                ...session,
                id,
                ...(mappedParent !== undefined ? { parentSessionId: mappedParent } : {}),
              }
              if (!skippedSessionIds.has(session.id)) restoredSessionIds.add(id)
              const existing = existingRows[index]
              // Older backups lack the marker. Keep known provenance on overwrite
              // and duplicate restores instead of promoting a plugin root to local.
              if (
                row.programmaticCreator === undefined &&
                existing?.programmaticCreator !== undefined
              ) {
                row.programmaticCreator = existing.programmaticCreator
              }
              return row
            })
            await applyCollection<ChatSession>({
              rows: prepared,
              table: db.sessions,
              kind: "sessions",
              opts,
              summary,
              idPrefix: "s",
              respectBuiltIn: false,
              syncFieldClocks: db.syncFieldClocks,
            })
          }
        }
        for (const media of previewMedia) await putMessageMedia(media, db)
        if (env.messages?.length) {
          await applyMessagesBatch({
            rows: env.messages,
            db,
            sessionMapping,
            opts,
            summary,
            skippedSessionIds,
            projectIdMap: authoredMaps.projects,
            messageIdMap,
            deferredMessagePatches,
          })
        }
        await finalizeRestoredMessageAndSessionRefs({
          db,
          restoredSessionIds,
          sessionMapping,
          messageIdMap,
          deferredMessagePatches,
        })
        const keptSessionStates: SessionStateRow[] = []
        for (const state of env.sessionState ?? []) {
          if (skippedSessionIds.has(state.sessionId)) {
            incrementCounter(summary.skipped, "sessionState")
            continue
          }
          keptSessionStates.push({
            ...state,
            sessionId: sessionMapping.get(state.sessionId) ?? state.sessionId,
          })
        }
        await applyKeyedCollection<SessionStateRow>({
          rows: keptSessionStates,
          table: db.sessionState,
          kind: "sessionState",
          opts,
          summary,
          keyOf: (r) => r.sessionId,
        })
        await restoreConversationSettings(db, env.conversationOverrides, opts, summary)
        if (attachmentBackup) {
          const liveAssets = skippedSessionIds.size
            ? attachmentBackup.assets.filter((asset) => !skippedSessionIds.has(asset.sessionId))
            : attachmentBackup.assets
          if (liveAssets.length > 0) {
            await restoreSessionAssetBackup(
              { assets: liveAssets, sources: attachmentBackup.sources },
              sessionMapping,
              opts.mergeStrategy,
              db
            )
          }
        }
      }

      await renewRestoreTransactionZone()
      // --- Files page (ADR-0200) -----------------------------------------
      // Bytes first (idempotent; a transcript import may already have put
      // them), then the folder tree, the items, Files-owned upload owners, and
      // finally the pins rebuilt from the items so nothing restored here is
      // collectable. Keys are identities (an item's key names its source, a
      // folder id is what items point at), so "duplicate" overwrites in place.
      if (!opts.includeSessions) {
        for (const media of previewMedia) {
          if (libraryMediaHashes.has(media.hash)) await putMessageMedia(media, db)
        }
      }
      await applyKeyedCollection<LibraryFolder>({
        rows: env.libraryFolders,
        table: db.libraryFolders,
        kind: "libraryFolders",
        opts,
        summary,
        keyOf: (row) => row.id,
      })
      await applyKeyedCollection<LibrarySmartCollection>({
        rows: env.libraryCollections,
        table: db.libraryCollections,
        kind: "libraryCollections",
        opts,
        summary,
        keyOf: (row) => row.id,
      })
      await applyKeyedCollection<LibraryItemRow>({
        rows: env.libraryItems?.map((item) =>
          item.originSessionId && sessionMapping.has(item.originSessionId)
            ? { ...item, originSessionId: sessionMapping.get(item.originSessionId)! }
            : item
        ),
        table: db.libraryItems,
        kind: "libraryItems",
        opts,
        summary,
        keyOf: (row) => row.key,
      })
      const restoredAssets = await restoreLibraryAssets(libraryAssets, opts.mergeStrategy, db)
      if (restoredAssets > 0) incrementCounter(summary.added, "libraryAssets")
      if (env.libraryItems?.length || libraryAssets.length) await reconcileLibraryPins(db)

      await renewRestoreTransactionZone()
      // --- Bots, Sites, Eval, Goals, Loops, Plans, Workflow Apps ----------
      await applyCollection<BotDefinitionRow>({
        rows: env.botDefinitions,
        table: db.botDefinitions,
        duplicateIds: copies.ids("botDefinitions"),
        kind: "botDefinitions",
        opts,
        summary,
        idPrefix: "botdef",
        respectBuiltIn: false,
      })
      await applyCollection<BotInstallationRow>({
        rows: env.botInstallations?.map((row) => sanitizeBotInstallationForRestore(row, opts)),
        table: db.botInstallations,
        kind: "botInstallations",
        opts,
        summary,
        idPrefix: "botinst",
        respectBuiltIn: false,
      })
      const relations = plan.relations ?? createRestoreRelations()
      await applyUniqueIndexedCollection<SiteProjectRow>({
        idMap: relations.siteIds,
        rows: env.siteProjects,
        table: db.siteProjects,
        kind: "siteProjects",
        opts,
        summary,
        findUniqueConflict: (row) =>
          db.siteProjects
            .where("[projectId+sourceRoot+sourceSubpath+executionTargetKey]")
            .equals([row.projectId, row.sourceRoot, row.sourceSubpath, row.executionTargetKey])
            .first(),
      })
      function siteChildren<T extends { siteId: string }>(rows: T[] | undefined, kind: string) {
        return rows?.flatMap((row) => {
          const siteId = relations.siteIds.get(row.siteId)
          if (!siteId) {
            incrementCounter(summary.skipped, kind)
            return []
          }
          return [{ ...row, siteId }]
        })
      }
      await applyUniqueIndexedCollection<SiteVersionRow>({
        rows: siteChildren(env.siteVersions, "siteVersions"),
        table: db.siteVersions,
        kind: "siteVersions",
        opts,
        summary,
        findUniqueConflict: (row) =>
          db.siteVersions.where("[siteId+sequence]").equals([row.siteId, row.sequence]).first(),
      })
      await applyCollection<SiteResourceRow>({
        rows: siteChildren(env.siteResources, "siteResources"),
        table: db.siteResources,
        kind: "siteResources",
        opts,
        summary,
        idPrefix: "sres",
        respectBuiltIn: false,
      })
      // Older streams could contain children whose dataset was never exported.
      for (const dataset of env.evalDatasets ?? []) relations.datasetIds.set(dataset.id, dataset.id)
      await applyCollection<EvalDataset>({
        rows: env.evalDatasets,
        duplicateIds: relations.datasetIds,
        table: db.evalDatasets,
        kind: "evalDatasets",
        opts,
        summary,
        idPrefix: "eds",
        respectBuiltIn: false,
      })
      const missingAssets = await casesMissingAssets(db, [
        ...(env.evalCases ?? []),
        ...(env.evalDatasetVersions?.flatMap((version) => version.cases ?? []) ?? []),
      ])
      // Legacy versions can resurrect deleted cases. Give copied datasets a
      // separate identity for every case, even those only present in snapshots.
      function resolveCaseId(id: string, copiedDataset: boolean) {
        const mapped = relations.caseIds.get(id)
        if (mapped || !copiedDataset) return mapped ?? id
        const copy = newRowId("ecase")
        relations.caseIds.set(id, copy)
        return copy
      }
      const cases = env.evalCases?.flatMap((row) => {
        const datasetId = relations.datasetIds.get(row.datasetId)
        if (!datasetId || missingAssets.has(row)) {
          relations.skippedCases.add(row.id)
          incrementCounter(summary.skipped, "evalCases")
          return []
        }
        return [{ ...row, id: resolveCaseId(row.id, datasetId !== row.datasetId), datasetId }]
      })
      await applyCollection<EvalCase>({
        rows: cases,
        duplicateIds: relations.caseIds,
        beforeWrite: (previous, next) => reconcileAssetReferences(previous, next, db),
        table: db.evalCases,
        kind: "evalCases",
        opts,
        summary,
        idPrefix: "ecase",
        respectBuiltIn: false,
      })
      const versions = env.evalDatasetVersions?.flatMap((version) => {
        const datasetId = relations.datasetIds.get(version.datasetId)
        if (
          !datasetId ||
          version.caseIds?.some((id) => relations.skippedCases.has(id)) ||
          version.cases?.some((row) => missingAssets.has(row) || relations.skippedCases.has(row.id))
        ) {
          incrementCounter(summary.skipped, "evalDatasetVersions")
          return []
        }
        const caseId = (id: string) => resolveCaseId(id, datasetId !== version.datasetId)
        return [
          {
            ...version,
            datasetId,
            ...(version.caseIds && { caseIds: version.caseIds.map(caseId) }),
            ...(version.cases && {
              cases: version.cases.map((row) => ({ ...row, id: caseId(row.id), datasetId })),
            }),
          },
        ]
      })
      await applyCollection<EvalDatasetVersion>({
        rows: versions,
        table: db.evalDatasetVersions,
        kind: "evalDatasetVersions",
        opts,
        summary,
        idPrefix: "edver",
        respectBuiltIn: false,
      })
      await applyUniqueIndexedCollection<TraceAnnotationRow>({
        rows: env.traceAnnotations?.map((row) => {
          const savedAsCaseId = row.savedAsCaseId && relations.caseIds.get(row.savedAsCaseId)
          return savedAsCaseId ? { ...row, savedAsCaseId } : row
        }),
        table: db.traceAnnotations,
        kind: "traceAnnotations",
        opts,
        summary,
        findUniqueConflict: (row) =>
          db.traceAnnotations.where("traceId").equals(row.traceId).first(),
      })
      const filterSkippedSession = <T extends { sessionId?: string }>(
        rows: T[] | undefined,
        kind: string
      ): T[] | undefined => {
        if (!rows || skippedSessionIds.size === 0) return rows
        const kept: T[] = []
        for (const row of rows) {
          if (row.sessionId && skippedSessionIds.has(row.sessionId)) {
            incrementCounter(summary.skipped, kind)
            continue
          }
          kept.push(row)
        }
        return kept
      }
      await applyCollection<Goal>({
        rows: filterSkippedSession(env.chatGoals, "chatGoals")?.map((row) =>
          row.sessionId && sessionMapping.has(row.sessionId)
            ? { ...row, sessionId: sessionMapping.get(row.sessionId)! }
            : row
        ),
        table: db.chatGoals,
        kind: "chatGoals",
        opts,
        summary,
        idPrefix: "goal",
        respectBuiltIn: false,
      })
      await applyCollection<Loop>({
        rows: filterSkippedSession(env.loops, "loops")?.map((row) =>
          sanitizeLoopForRestore(row, sessionMapping)
        ),
        table: db.loops,
        kind: "loops",
        opts,
        summary,
        idPrefix: "loop",
        respectBuiltIn: false,
      })
      await applyCollection<AgentPlan>({
        rows: filterSkippedSession(env.agentPlans, "agentPlans")?.map((row) =>
          row.sessionId && sessionMapping.has(row.sessionId)
            ? { ...row, sessionId: sessionMapping.get(row.sessionId)! }
            : row
        ),
        table: db.agentPlans,
        duplicateIds: copies.ids("agentPlans"),
        kind: "agentPlans",
        opts,
        summary,
        idPrefix: "plan",
        respectBuiltIn: false,
      })
      await applyUniqueIndexedCollection<WorkflowApp>({
        rows: env.workflowApps,
        table: db.workflowApps,
        kind: "workflowApps",
        opts,
        summary,
        findUniqueConflict: (row) =>
          db.workflowApps.where("[accountId+slug]").equals([row.accountId, row.slug]).first(),
      })

      await renewRestoreTransactionZone()
      // --- Digital Twin originals ----------------------------------------
      // Bytes first (a transcript import has already put every preview), then
      // the owner rows rebuilt from the restored sources: a source whose bytes
      // arrived holds them again, one whose bytes did not becomes text-only.
      if (!opts.includeSessions) {
        for (const media of previewMedia) {
          if (twinOriginalHashes.has(media.hash)) await putMessageMedia(media, db)
        }
      }
      if (env.twinSources?.length) {
        const released = await reconcileTwinSourceOriginals(db)
        await collectReleasedTwinSourceOriginals(released, db)
      }

      await renewRestoreTransactionZone()
      // --- Video jobs (ADR-0205) ----------------------------------------
      // Settled rows only (see `isPortableVideoJob`). A session-bound job is
      // restored only with its session, pointing at the id the session got.
      await applyKeyedCollection<MediaGenerationJobRow>({
        rows: filterSkippedSession(env.mediaGenerationJobs, "mediaGenerationJobs")
          ?.filter(
            (row) => !row.sessionId || (opts.includeSessions && sessionMapping.has(row.sessionId))
          )
          .map((row) => remapVideoJobSession(row, sessionMapping)),
        table: db.mediaGenerationJobs,
        kind: "mediaGenerationJobs",
        opts,
        summary,
        keyOf: (row) => row.id,
      })
    }
  )

  const restoreRows = async () => {
    if (env.agentTeams?.length || env.agentTeammates?.length || env.agentTeamTasks?.length) {
      const { withAgentTeamDefinitionRestore } =
        await import("@/stores/squads/agent-team-store/dexie-bridge")
      await withAgentTeamDefinitionRestore(restoreTransaction)
    } else await restoreTransaction()
  }
  if (restoredSecrets) {
    await withRestoredProviderSecrets(
      restoredSecrets,
      { db, assertActive: assertTarget },
      (ref) => {
        restoredSecretsRef = ref
        return restoreRows()
      }
    )
  } else {
    await restoreRows()
  }

  // The rows are committed. What follows writes to stores of this device or of
  // the active account, so it stops once that is no longer this restore's.
  let step = "postCommit"
  const afterCommit = (next: string) => {
    step = next
    assertTarget()
  }
  try {
    assertTarget()
    // Restore pet appearance files after the transaction commits: their bytes
    // are verified by content hash, which cannot run inside the Dexie
    // transaction, and orphan pruning needs the model rows in place.
    if (wholePackage && carriesPetAppearance(env)) {
      const port = await loadPetAssetsBackupPort()
      if (port) {
        afterCommit("petAssets")
        const state = emptyPetAppearanceRestore()
        state.carried = true
        await restorePetAssetBatch({
          port,
          rows: env.petAssets ?? [],
          sources: extras.petAssetSources ?? collectPetAssetSources(env.petAssetChunks),
          mergeStrategy: opts.mergeStrategy,
          summary,
          state,
        })
        await finishPetAppearanceRestore({ port, summary, state })
      }
    }
    invalidateStorageStatsCache()
    await invalidateBuiltInSeedState(db).catch(() => undefined)
    if (opts.includeSessions && (env.sessions?.length || env.messages?.length)) {
      invalidateResidentCorpus()
    }

    // --- Stage 3: write the localStorage face --------------------------------
    // Dexie has committed. Anything that fails from here on triggers a
    // best-effort restore from `preSnap` so the localStorage face stays in
    // lockstep with what the user had before the import.
    let lsReport: LocalStorageImportReport | undefined
    if (snapshotEnv && env.localStorageSnapshots) {
      afterCommit("localStorageSnapshots")
      try {
        const result = writeAllSnapshots(
          SNAPSHOT_MODULES,
          env.localStorageSnapshots,
          opts.mergeStrategy,
          snapshotEnv
        )
        lsReport = {
          written: result.written,
          skipped: result.skipped,
          errors: result.errors,
        }
        if (result.errors.length > 0) {
          const restored = restoreFromPreSnap(SNAPSHOT_MODULES, preSnap, snapshotEnv)
          lsReport.restoredFromPreSnap = [...restored.restored, ...restored.cleared]
        }
      } catch (err) {
        const restored = restoreFromPreSnap(SNAPSHOT_MODULES, preSnap, snapshotEnv)
        lsReport = {
          written: [],
          skipped: [],
          errors: [
            {
              key: "*",
              error: err instanceof Error ? err.message : String(err),
            },
          ],
          restoredFromPreSnap: [...restored.restored, ...restored.cleared],
        }
      }
    }
    if (lsReport) summary.localStorage = lsReport

    // --- Stage 4: Tauri MCP projection (best-effort) -------------------------
    afterCommit("mcpServers")
    const project = extras.projectMcp ?? projectMcpToAllAgents
    try {
      const syncResults = await project()
      if (syncResults.length > 0) summary.syncResults = syncResults
    } catch (err) {
      summary.syncResults = [
        {
          agentId: "*",
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
        },
      ]
    }
  } catch (error) {
    // A streamed restore counts the slices before this one in as well.
    throw wholePackage ? asPartialRestore(error, summary, step) : error
  }

  return { summary, authoredMaps }
}

function validateRetrievalProfileRow(row: RetrievalProfileRow): RetrievalProfileRow {
  if (
    !row ||
    typeof row !== "object" ||
    row.schemaVersion !== 1 ||
    !row.id ||
    !row.fingerprint ||
    // `schemaVersion`, not `version`: the profile has never had a `version`
    // field, so this read was always `undefined` and rejected every valid
    // package that carried a retrieval profile.
    row.profile?.schemaVersion !== 1 ||
    row.profile.id !== row.id ||
    !Number.isFinite(row.createdAt) ||
    !Number.isFinite(row.updatedAt)
  ) {
    throw new Error("Retrieval profile backup row is invalid")
  }
  return {
    id: row.id,
    schemaVersion: 1,
    fingerprint: row.fingerprint,
    profile: row.profile,
    active: row.active === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function validateRetrievalEncryptedContentRow(
  row: RetrievalEncryptedContentRow
): RetrievalEncryptedContentRow {
  const allowedKinds = new Set(["canonical", "safe_projection", "evidence_excerpt"])
  if (
    !row ||
    typeof row !== "object" ||
    !row.id ||
    !row.entityType ||
    !row.entityId ||
    !row.corpusId ||
    !allowedKinds.has(row.kind) ||
    row.envelope?.version !== 1 ||
    row.envelope.algorithm !== "AES-256-GCM" ||
    !row.envelope.keyId ||
    !row.envelope.iv ||
    !row.envelope.ciphertext ||
    !row.envelope.aadHash ||
    !Number.isFinite(row.createdAt) ||
    !Number.isFinite(row.updatedAt)
  ) {
    throw new Error("Encrypted retrieval content backup row is invalid")
  }
  return {
    id: row.id,
    entityType: row.entityType,
    entityId: row.entityId,
    corpusId: row.corpusId,
    ...(row.generationId ? { generationId: row.generationId } : {}),
    kind: row.kind,
    envelope: {
      version: 1,
      algorithm: "AES-256-GCM",
      keyId: row.envelope.keyId,
      iv: row.envelope.iv,
      ciphertext: row.envelope.ciphertext,
      aadHash: row.envelope.aadHash,
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function validateRetrievalTombstoneRow(row: RetrievalTombstoneRow): RetrievalTombstoneRow {
  const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  if (
    !row ||
    typeof row !== "object" ||
    !row.id ||
    !row.entityType ||
    !row.entityId ||
    !row.corpusId ||
    !Number.isFinite(row.createdAt) ||
    !isStringArray(row.acknowledgedDeviceIds) ||
    !isStringArray(row.pendingDeviceIds) ||
    (row.eligiblePurgeAt !== undefined && !Number.isFinite(row.eligiblePurgeAt))
  ) {
    throw new Error("Retrieval tombstone backup row is invalid")
  }
  return {
    id: row.id,
    entityType: row.entityType,
    entityId: row.entityId,
    corpusId: row.corpusId,
    createdAt: row.createdAt,
    acknowledgedDeviceIds: [...row.acknowledgedDeviceIds],
    pendingDeviceIds: [...row.pendingDeviceIds],
    ...(row.eligiblePurgeAt !== undefined ? { eligiblePurgeAt: row.eligiblePurgeAt } : {}),
  }
}

/**
 * Merge two records of the same deletion. The merge is monotonic on purpose:
 * `skip`/`overwrite` semantics would let an older package weaken a deletion
 * the user already performed on another device.
 * - ack sets union (either side having seen the delete counts);
 * - pending sets union minus the merged acks;
 * - `createdAt` keeps the earliest record of the deletion;
 * - `eligiblePurgeAt` survives only while the merged row still has no pending
 *   devices — a pending ack defers purge, matching `acknowledgeRetrievalTombstone`.
 */
function mergeRetrievalTombstone(
  local: RetrievalTombstoneRow,
  incoming: RetrievalTombstoneRow
): RetrievalTombstoneRow {
  const acknowledgedDeviceIds = [
    ...new Set([...local.acknowledgedDeviceIds, ...incoming.acknowledgedDeviceIds]),
  ].sort()
  const pendingDeviceIds = [...new Set([...local.pendingDeviceIds, ...incoming.pendingDeviceIds])]
    .filter((id) => !acknowledgedDeviceIds.includes(id))
    .sort()
  const eligiblePurgeAt =
    pendingDeviceIds.length === 0
      ? [local.eligiblePurgeAt, incoming.eligiblePurgeAt]
          .filter((value): value is number => value !== undefined)
          .sort((a, b) => a - b)[0]
      : undefined
  return {
    ...incoming,
    createdAt: Math.min(local.createdAt, incoming.createdAt),
    acknowledgedDeviceIds,
    pendingDeviceIds,
    ...(eligiblePurgeAt !== undefined ? { eligiblePurgeAt } : {}),
  }
}

/**
 * Apply tombstones and enforce them: every row purges the surviving local
 * copy of its entity — encrypted retrieval projections for any entity type,
 * and for `entityType === "memory"` the canonical memory row plus its
 * evidence, mirroring what `hardDeleteMemories` did on the source device.
 * Without the purge step the tombstone would be a note nobody reads and the
 * resurrected rows would re-index on the next generation build.
 */
async function applyRetrievalTombstones(args: {
  rows: RetrievalTombstoneRow[]
  db: CogniaDB
  summary: ImportSummary
}): Promise<void> {
  const { rows, db, summary } = args
  for (const row of rows) {
    const existing = await db.retrievalTombstones.get(row.id)
    await db.retrievalTombstones.put(existing ? mergeRetrievalTombstone(existing, row) : row)
    incrementCounter(summary[existing ? "overwritten" : "added"], "retrievalTombstones")

    await db.retrievalEncryptedContent
      .where("[entityType+entityId]")
      .equals([row.entityType, row.entityId])
      .delete()
    if (row.entityType === "memory") {
      // This Host's paired clients mirror `memories` too, and hear about the
      // purge only through a sync tombstone, stamped past the row it replaces.
      await recordTombstones("memories", [row.entityId])
      await db.memories.delete(row.entityId)
      await db.memoryEvidence.where("memoryId").equals(row.entityId).delete()
    }
  }
}

/** Batch size for bulkGet/bulkPut during backup restore (bounds per-step I/O and memory). */
export const IMPORT_BATCH_SIZE = 500

interface BatchableTable<T> {
  get(id: string): Promise<T | undefined>
  put(row: T): Promise<unknown>
  bulkGet?(ids: string[]): Promise<Array<T | undefined>>
  bulkPut?(rows: readonly T[]): Promise<unknown>
  readonly name?: string
  readonly db?: unknown
}

/** Paired clients may already be past the stamps these rows were restored with. */
async function announceWrites(
  table: { readonly name?: string; readonly db?: unknown },
  ids: readonly string[]
): Promise<void> {
  if (table.name && table.db && ids.length > 0)
    await announceRestoredRows(table.db as CogniaDB, table.name, ids)
}

interface ApplyArgs<T extends { id: string }> {
  /** The ids planned for copies, by original id. An unplanned copy's id is added. */
  duplicateIds?: Map<string, string>
  beforeWrite?: (replaced: T[], writes: T[]) => Promise<void>
  rows: T[] | undefined
  table: BatchableTable<NoInfer<T>>
  kind: string
  opts: ImportOptions
  summary: ImportSummary
  idPrefix: string
  /** Default true. When true, local rows with isBuiltIn=true are never overwritten. */
  respectBuiltIn?: boolean
  /** Account Sync field clocks table for tombstone-aware `skip` restores. */
  syncFieldClocks?: Pick<CogniaDB["syncFieldClocks"], "bulkGet">
}

/**
 * A restored row belongs to this database. The stamp says it is an untouched
 * mirror of a paired Host's row, which a later rebuild of the mirror may remove
 * (`SNAPSHOT_MIRROR_TABLES`).
 */
function ownRow<T>(row: T): T {
  if (!row || typeof row !== "object" || !("syncedFromHostAt" in row)) return row
  const own: T & { syncedFromHostAt?: unknown } = { ...row }
  delete own.syncedFromHostAt
  return own
}

export async function applyCollection<T extends { id: string }>(args: ApplyArgs<T>): Promise<void> {
  const { rows, table, kind, opts, summary, idPrefix, syncFieldClocks } = args
  const respectBuiltIn = args.respectBuiltIn ?? true
  if (!rows || rows.length === 0) return
  const checkTombstones =
    opts.mergeStrategy === "skip" &&
    !opts.restoreDeleted &&
    Boolean(syncFieldClocks) &&
    ACCOUNT_SYNC_TABLES.has(kind as CoreTableName)
  const duplicating = opts.mergeStrategy === "duplicate"
  const written: string[] = []

  for (let offset = 0; offset < rows.length; offset += IMPORT_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + IMPORT_BATCH_SIZE).map(ownRow)
    const keys = batch.map((row) => row.id)
    const fetched = table.bulkGet
      ? await table.bulkGet(keys)
      : await Promise.all(keys.map((key) => table.get(key)))
    const clockRows = checkTombstones
      ? await syncFieldClocks!.bulkGet(keys.map((id) => [kind, id] as [string, string]))
      : undefined
    const seen = new Map<string, T>()
    const toPut: T[] = []
    const replaced: T[] = []

    for (let index = 0; index < batch.length; index += 1) {
      const row = batch[index]!
      const existing = seen.get(row.id) ?? fetched[index]
      if (existing && respectBuiltIn && (existing as BuiltInRow).isBuiltIn) {
        incrementCounter(summary.builtInsSkipped, kind)
        continue
      }
      const planned = duplicating ? args.duplicateIds?.get(row.id) : undefined
      const plannedCopy = planned !== undefined && planned !== row.id ? planned : undefined
      if (duplicating && (existing || plannedCopy)) {
        const copy = { ...row, id: plannedCopy ?? newRowId(idPrefix) }
        args.duplicateIds?.set(row.id, copy.id)
        if ("isBuiltIn" in copy) {
          ;(copy as Record<string, unknown>).isBuiltIn = false
        }
        toPut.push(copy as T)
        seen.set(copy.id, copy as T)
        incrementCounter(summary.added, kind)
        continue
      }
      if (!existing) {
        if (clockRows?.[index]?.tombstone !== undefined) {
          incrementCounter(summary.skipped, kind)
          continue
        }
        toPut.push(row)
        seen.set(row.id, row)
        incrementCounter(summary.added, kind)
        continue
      }
      switch (opts.mergeStrategy) {
        case "skip":
          incrementCounter(summary.skipped, kind)
          break
        case "overwrite":
          if (args.beforeWrite) replaced.push(existing)
          toPut.push(row)
          seen.set(row.id, row)
          incrementCounter(summary.overwritten, kind)
          break
      }
    }

    if (toPut.length > 0) {
      if (args.beforeWrite) await args.beforeWrite(replaced, toPut)
      if (table.bulkPut) await table.bulkPut(toPut)
      else for (const item of toPut) await table.put(item)
      for (const item of toPut) written.push(item.id)
    }
  }
  await announceWrites(table, written)
}

interface KeyedApplyArgs<T> {
  rows: T[] | undefined
  table: BatchableTable<NoInfer<T>>
  kind: string
  opts: ImportOptions
  summary: ImportSummary
  keyOf: (row: T) => string
}

/**
 * Restore a table carrying a secondary unique index (e.g. `traceAnnotations.&traceId`,
 * `siteVersions.&[siteId+sequence]`, `workflowApps.&[accountId+slug]`).
 * A duplicate can take a fresh primary key, but cannot reuse a natural key.
 * Explicitly skip those collisions without deleting the local graph.
 */
async function applyUniqueIndexedCollection<T extends { id: string }>(args: {
  rows: T[] | undefined
  table: {
    get(id: string): Promise<T | undefined>
    put(row: T): Promise<unknown>
    readonly name?: string
    readonly db?: unknown
  }
  kind: string
  opts: ImportOptions
  summary: ImportSummary
  idMap?: Map<string, string>
  findUniqueConflict: (row: T) => Promise<T | undefined>
}): Promise<void> {
  const { rows, table, kind, opts, summary, findUniqueConflict } = args
  if (!rows || rows.length === 0) return
  const written: string[] = []
  for (const row of rows.map(ownRow)) {
    const natural = await findUniqueConflict(row)
    const conflict = natural ?? (await table.get(row.id))
    if (
      conflict &&
      (opts.mergeStrategy === "skip" || (opts.mergeStrategy === "duplicate" && natural))
    ) {
      // Missing children can be restored under skip only if the existing
      // parent matches both the exported identity and its natural key.
      if (opts.mergeStrategy === "skip" && natural?.id === row.id) args.idMap?.set(row.id, row.id)
      incrementCounter(summary.skipped, kind)
      continue
    }
    // Overwrite a natural-key match in place. Removing it would leave the
    // device's versions, resources and other local references dangling.
    const duplicate = conflict && opts.mergeStrategy === "duplicate"
    const id = duplicate ? newRowId(kind) : (conflict?.id ?? row.id)
    await table.put(id === row.id ? row : { ...row, id })
    written.push(id)
    args.idMap?.set(row.id, id)
    incrementCounter(conflict && !duplicate ? summary.overwritten : summary.added, kind)
  }
  await announceWrites(table, written)
}

export async function applyMessagesBatch(args: {
  rows: StoredMessage[]
  db: CogniaDB
  sessionMapping: ReadonlyMap<string, string>
  opts: ImportOptions
  summary: ImportSummary
  skippedSessionIds?: ReadonlySet<string>
  projectIdMap?: ReadonlyMap<string, string>
  messageIdMap?: Map<string, string>
  deferredMessagePatches?: DeferredMessageRefPatch[]
}): Promise<void> {
  const {
    rows,
    db,
    sessionMapping,
    opts,
    summary,
    skippedSessionIds,
    projectIdMap,
    messageIdMap,
    deferredMessagePatches,
  } = args
  const checkTombstones = opts.mergeStrategy === "skip" && !opts.restoreDeleted
  const localMessageIdMap = messageIdMap ?? new Map<string, string>()

  for (let offset = 0; offset < rows.length; offset += IMPORT_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + IMPORT_BATCH_SIZE)
    const keys = batch.map((message) => message.id)
    const existingRows = await db.messages.bulkGet(keys)
    const clockRows = checkTombstones
      ? await db.syncFieldClocks.bulkGet(keys.map((id) => ["messages", id] as [string, string]))
      : undefined

    // Pass 1: filter skipped/tombstoned rows and assign final IDs up front so
    // intra-batch `branchOwnerId` and `replyTo.messageId` references resolve cleanly.
    const surviving: Array<{
      message: StoredMessage
      existing: StoredMessage | undefined
      id: string
    }> = []
    for (let index = 0; index < batch.length; index += 1) {
      const message = batch[index]!
      if (skippedSessionIds?.has(message.sessionId)) {
        incrementCounter(summary.skipped, "messages")
        continue
      }
      const existing = existingRows[index]
      if (existing && opts.mergeStrategy === "skip") {
        incrementCounter(summary.skipped, "messages")
        continue
      }
      if (!existing && clockRows?.[index]?.tombstone !== undefined) {
        incrementCounter(summary.skipped, "messages")
        continue
      }
      const id =
        opts.mergeStrategy === "duplicate"
          ? (localMessageIdMap.get(message.id) ?? (existing ? newRowId("m") : message.id))
          : message.id
      if (id !== message.id) {
        localMessageIdMap.set(message.id, id)
      }
      surviving.push({ message, existing, id })
    }

    // Pass 2: materialize rows with remapped sessionId, projectId, and branch/quote IDs.
    const toPut: StoredMessage[] = []
    const mediaRefDeleteIds: string[] = []
    const mediaRefsToPut = []
    for (const { message, existing, id } of surviving) {
      const remappedProjectId =
        message.projectId && projectIdMap?.has(message.projectId)
          ? projectIdMap.get(message.projectId)!
          : message.projectId
      const baseMeta = preservePersonalMarkMetadata(message.metadata, existing?.metadata, {
        rowExists: !!existing && id === message.id,
      })
      const remappedMeta =
        opts.mergeStrategy === "duplicate"
          ? remapMessageMetadataIds(baseMeta, localMessageIdMap, id, deferredMessagePatches)
          : baseMeta
      const row: StoredMessage = {
        ...message,
        id,
        sessionId: sessionMapping.get(message.sessionId) ?? message.sessionId,
        ...(remappedProjectId !== undefined ? { projectId: remappedProjectId } : {}),
        metadata: remappedMeta,
      }
      toPut.push(row)
      mediaRefDeleteIds.push(id)
      const refs = messageMediaRefRows(id, row.sessionId, row.parts)
      if (refs.length > 0) mediaRefsToPut.push(...refs)
      incrementCounter(
        existing && opts.mergeStrategy === "overwrite" ? summary.overwritten : summary.added,
        "messages"
      )
    }
    if (toPut.length > 0) await db.messages.bulkPut(toPut)
    if (mediaRefDeleteIds.length > 0) {
      await db.messageMediaRefs.where("messageId").anyOf(mediaRefDeleteIds).delete()
    }
    if (mediaRefsToPut.length > 0) await db.messageMediaRefs.bulkPut(mediaRefsToPut)
  }
}

function sanitizeBotInstallationForRestore(
  row: BotInstallationRow,
  opts: ImportOptions
): BotInstallationRow {
  const next: BotInstallationRow = {
    ...row,
    paused: true,
    config: opts.includeApiKey
      ? row.config
      : (deepStripSecrets(row.config) as Record<string, unknown>),
  }
  delete next.syncedFromHost
  delete next.triggerState
  delete next.automationCancellations
  delete next.monitor
  delete next.owner
  return next
}

function sanitizeLoopForRestore(row: Loop, sessionMapping: ReadonlyMap<string, string>): Loop {
  const remappedSessionId =
    row.sessionId && sessionMapping.has(row.sessionId)
      ? sessionMapping.get(row.sessionId)!
      : row.sessionId
  const activeStatuses = new Set(["running", "waiting", "active"])
  return {
    ...row,
    sessionId: remappedSessionId,
    status: activeStatuses.has(String(row.status)) ? ("paused" as Loop["status"]) : row.status,
  }
}

/**
 * Variant for tables whose primary key isn't `id` (workspaceApprovals uses
 * `path`, sessionState uses `sessionId`, etc.). The "duplicate" strategy
 * collapses to "overwrite" for these tables — their natural keys are
 * intentional, and a duplicate would silently shadow the original.
 */
/**
 * The media rows (and their bytes) this import will actually write. A package
 * carries its transcripts' media even when sessions are not being imported;
 * the validator refuses any row it was not told to expect, so rows outside
 * `allowed` — and the chunks or decoded sources only they reference — are
 * dropped here rather than failing the whole import.
 */
function selectMediaBackup(
  rows: MessageMediaBackupRow[] | undefined,
  chunks: SessionAssetSourceChunk[] | undefined,
  sources: ReadonlyMap<string, Blob> | undefined,
  allowed: ReadonlySet<string>
): {
  rows: MessageMediaBackupRow[] | undefined
  chunks: SessionAssetSourceChunk[] | undefined
  sources: ReadonlyMap<string, Blob> | undefined
} {
  if (!Array.isArray(rows)) return { rows, chunks, sources }
  const kept = rows.filter((row) => row && typeof row === "object" && allowed.has(row.hash))
  const variants = new Set(
    kept.flatMap(
      (row) => [row.blobHash, row.thumbHash, row.originalHash].filter(Boolean) as string[]
    )
  )
  return {
    rows: kept,
    chunks: Array.isArray(chunks)
      ? chunks.filter((chunk) => variants.has(chunk?.contentHash))
      : chunks,
    sources: sources ? new Map([...sources].filter(([hash]) => variants.has(hash))) : undefined,
  }
}

export async function applyKeyedCollection<T>(args: KeyedApplyArgs<T>): Promise<void> {
  const { rows, table, kind, opts, summary, keyOf } = args
  if (!rows || rows.length === 0) return
  const written: string[] = []
  for (let offset = 0; offset < rows.length; offset += IMPORT_BATCH_SIZE) {
    const batch = rows.slice(offset, offset + IMPORT_BATCH_SIZE).map(ownRow)
    const keys = batch.map(keyOf)
    const fetched = table.bulkGet
      ? await table.bulkGet(keys)
      : await Promise.all(keys.map((key) => table.get(key)))
    const seen = new Map<string, T>()
    const toPut: T[] = []
    for (let index = 0; index < batch.length; index += 1) {
      const row = batch[index]!
      const key = keys[index]!
      const existing = seen.get(key) ?? fetched[index]
      if (!existing) {
        toPut.push(row)
        seen.set(key, row)
        incrementCounter(summary.added, kind)
        continue
      }
      if (opts.mergeStrategy === "skip") {
        incrementCounter(summary.skipped, kind)
      } else {
        toPut.push(row)
        seen.set(key, row)
        incrementCounter(summary.overwritten, kind)
      }
    }
    if (toPut.length > 0) {
      if (table.bulkPut) await table.bulkPut(toPut)
      else for (const item of toPut) await table.put(item)
      for (const item of toPut) written.push(keyOf(item))
    }
  }
  await announceWrites(table, written)
}

interface ArtifactAppsArgs {
  copies: RestoreCopies
  publications: ArtifactPublication[] | undefined
  data: ArtifactAppDataRow[] | undefined
  snapshots: ArtifactAppDataSnapshot[] | undefined
  db: CogniaDB
  opts: ImportOptions
  summary: ImportSummary
}

/**
 * Artifact App rows (ADR-0261). A publication is immutable, so writing one
 * that exists is a no-op. An app's data is one set per Artifact, as are the
 * snapshots that pair with it: where this database already holds data for an
 * Artifact, `overwrite` replaces the set and its snapshots wholesale, and
 * `skip` and `duplicate` keep the local set. Merging key by key could mix two
 * versions of the app's data the app never wrote together.
 *
 * A copied Artifact takes its data along under its new id. Its publications
 * stay behind: each one's digest covers the id of the Artifact it was
 * published from, so the copy is published again when it is installed. The
 * data snapshots pair with those publications and stay behind with them.
 *
 * Installs never travel. A window already open on this device keeps the data
 * it started with until it is relaunched.
 */
async function applyArtifactApps(args: ArtifactAppsArgs): Promise<void> {
  const { copies, db, opts, summary } = args
  for (const row of args.publications ?? []) {
    if (
      copies.copyOf("artifacts", row.artifactId) ||
      (await db.artifactPublications.get(row.publicationId))
    ) {
      incrementCounter(summary.skipped, "artifactPublications")
      continue
    }
    await db.artifactPublications.put(row)
    incrementCounter(summary.added, "artifactPublications")
  }
  const byArtifact = new Map<string, ArtifactAppDataRow[]>()
  for (const row of args.data ?? []) {
    const artifactId = copies.copyOf("artifacts", row.artifactId) ?? row.artifactId
    const rows = byArtifact.get(artifactId) ?? []
    rows.push(artifactId === row.artifactId ? row : { ...row, artifactId })
    byArtifact.set(artifactId, rows)
  }
  const snapshotsByArtifact = new Map<string, ArtifactAppDataSnapshot[]>()
  for (const row of args.snapshots ?? []) {
    if (copies.copyOf("artifacts", row.artifactId)) {
      incrementCounter(summary.skipped, "artifactAppDataSnapshots")
      continue
    }
    snapshotsByArtifact.set(row.artifactId, [
      ...(snapshotsByArtifact.get(row.artifactId) ?? []),
      row,
    ])
  }
  for (const artifactId of new Set([...byArtifact.keys(), ...snapshotsByArtifact.keys()])) {
    const rows = byArtifact.get(artifactId) ?? []
    const snapshots = snapshotsByArtifact.get(artifactId) ?? []
    const local =
      (await db.artifactAppData.where("artifactId").equals(artifactId).count()) +
      (await db.artifactAppDataSnapshots.where("artifactId").equals(artifactId).count())
    const count = (target: Record<string, number>) => {
      if (rows.length) incrementCounterBy(target, "artifactAppData", rows.length)
      if (snapshots.length) incrementCounterBy(target, "artifactAppDataSnapshots", snapshots.length)
    }
    if (local > 0 && opts.mergeStrategy !== "overwrite") {
      count(summary.skipped)
      continue
    }
    await db.artifactAppData.where("artifactId").equals(artifactId).delete()
    await db.artifactAppDataSnapshots.where("artifactId").equals(artifactId).delete()
    if (rows.length) await db.artifactAppData.bulkPut(rows)
    if (snapshots.length) await db.artifactAppDataSnapshots.bulkPut(snapshots)
    count(local > 0 ? summary.overwritten : summary.added)
  }
}

interface MemoryBundleArgs {
  memories: Memory[] | undefined
  evidence: MemoryEvidence[] | undefined
  jobs: MemoryJob[] | undefined
  audits: MemoryAuditEvent[] | undefined
  db: CogniaDB
  opts: ImportOptions
  summary: ImportSummary
}

async function applyMemoryBundle(args: MemoryBundleArgs): Promise<void> {
  const { db, opts, summary } = args
  const memories = (args.memories ?? []).flatMap((row) => {
    const safe = sanitizeImportedMemory(row)
    return safe ? [safe] : []
  })
  const evidence = (args.evidence ?? []).flatMap((row) => {
    const safe = sanitizeImportedEvidence(row)
    return safe ? [safe] : []
  })
  const jobs = (args.jobs ?? []).flatMap((row) => {
    const safe = sanitizeImportedJob(row)
    return safe ? [safe] : []
  })
  const audits = (args.audits ?? []).flatMap((row) => {
    const safe = sanitizeImportedAudit(row)
    return safe ? [safe] : []
  })
  const importedMemoryIds = new Set(memories.map((memory) => memory.id))
  const memoryIdMap = new Map<string, string>()
  const evidenceIdMap = new Map<string, string>()

  for (const memory of memories) {
    // A revision snapshot whose owner is not in this package would attach, by
    // id, to whatever local memory happens to hold that id — and could then be
    // "restored" into it. Drop it before it is written.
    if (memory.revisionOf !== undefined && !importedMemoryIds.has(memory.revisionOf)) {
      incrementCounter(summary.skipped, "memories")
      continue
    }
    const importedId = await applyMappedRow({
      row: memory,
      table: db.memories,
      kind: "memories",
      idPrefix: "mem",
      opts,
      summary,
    })
    if (importedId) memoryIdMap.set(memory.id, importedId)
  }

  for (const memory of memories) {
    const importedId = memoryIdMap.get(memory.id)
    if (!importedId) continue
    // A revision snapshot belongs to exactly one memory. Its owner must have
    // come with this package — otherwise the snapshot would attach, by id, to
    // whatever local memory happens to hold that id and could be "restored"
    // into it — and must follow its owner to a remapped id.
    if (memory.revisionOf !== undefined) {
      const ownerId = memoryIdMap.get(memory.revisionOf) ?? memory.revisionOf
      if (ownerId !== memory.revisionOf) {
        await db.memories.update(importedId, { revisionOf: ownerId, supersededById: ownerId })
      }
      continue
    }
    const supersededById = memory.supersededById
      ? (memoryIdMap.get(memory.supersededById) ?? memory.supersededById)
      : undefined
    const conflictWithIds = memory.conflictWithIds?.map((id) => memoryIdMap.get(id) ?? id)
    if (
      supersededById !== memory.supersededById ||
      conflictWithIds?.some((id, index) => id !== memory.conflictWithIds?.[index])
    ) {
      await db.memories.update(importedId, { supersededById, conflictWithIds })
    }
  }

  for (const item of evidence) {
    if (item.memoryId && importedMemoryIds.has(item.memoryId) && !memoryIdMap.has(item.memoryId)) {
      incrementCounter(summary.skipped, "memoryEvidence")
      continue
    }
    const row: MemoryEvidence = {
      ...item,
      ...(item.memoryId ? { memoryId: memoryIdMap.get(item.memoryId) ?? item.memoryId } : {}),
    }
    const importedId = await applyMappedRow({
      row,
      table: db.memoryEvidence,
      kind: "memoryEvidence",
      idPrefix: "mev",
      opts,
      summary,
    })
    if (importedId) evidenceIdMap.set(item.id, importedId)
  }

  for (const item of jobs) {
    await applyMappedRow<MemoryJob>({
      row: {
        ...item,
        evidenceIds: item.evidenceIds.map((id) => evidenceIdMap.get(id) ?? id),
        // A targeted job (`project-claim-revalidate`) names the row it acts on;
        // the import remaps memory ids, so without this the restored job would
        // point at whatever previously held that id — or at nothing.
        ...(item.memoryId ? { memoryId: memoryIdMap.get(item.memoryId) ?? item.memoryId } : {}),
      },
      table: db.memoryJobs,
      kind: "memoryJobs",
      idPrefix: "mjob",
      opts,
      summary,
    })
  }

  for (const item of audits) {
    if (item.memoryId && importedMemoryIds.has(item.memoryId) && !memoryIdMap.has(item.memoryId)) {
      incrementCounter(summary.skipped, "memoryAuditEvents")
      continue
    }
    await applyMappedRow({
      row: {
        ...item,
        ...(item.memoryId ? { memoryId: memoryIdMap.get(item.memoryId) ?? item.memoryId } : {}),
      },
      table: db.memoryAuditEvents,
      kind: "memoryAuditEvents",
      idPrefix: "maudit",
      opts,
      summary,
    })
  }

  // Belief counters are derived from evidence and were deliberately not
  // imported (see `sanitizeImportedMemory`); recompute them from the evidence
  // that actually landed, against the database being imported into.
  for (const memoryId of new Set(memoryIdMap.values())) {
    const rows = await db.memoryEvidence.where("memoryId").equals(memoryId).toArray()
    await db.memories.update(memoryId, { beliefInputs: computeBeliefInputs(rows) })
  }
}

const MEMORY_SCOPES = new Set(["global", "workspace", "character", "agent"])
const MEMORY_TYPES = new Set(["semantic", "episodic", "procedural"])
const MEMORY_STATUSES = new Set(["active", "invalidated"])
const MEMORY_PROVENANCE = new Set(["user", "explicit", "inbound", "system", "external"])
// Derived, never hand-listed: a kind added to the union but missed here used to
// be silently dropped on restore, taking the row's provenance with it.
const EVIDENCE_KINDS = new Set<string>(MEMORY_EVIDENCE_KINDS)
const JOB_KINDS = new Set<string>(MEMORY_JOB_KINDS)
const JOB_STATUSES = new Set([
  "queued",
  "running",
  "retry_wait",
  "succeeded",
  "no_output",
  "skipped",
  "failed",
  "cancelled",
  "completed",
])
// Keyed by the union so a new audit action cannot be added without deciding
// here whether a backup may carry it. The hand-written list this replaced had
// already fallen behind (`feedback` rows were dropped on every restore).
const AUDIT_ACTION_TABLE: Record<MemoryAuditAction, true> = {
  "recall-allowed": true,
  "recall-denied": true,
  "learn-allowed": true,
  "learn-denied": true,
  created: true,
  revised: true,
  promoted: true,
  invalidated: true,
  deleted: true,
  conflict: true,
  pinned: true,
  unpinned: true,
  restored: true,
  relocated: true,
  feedback: true,
}
const AUDIT_ACTIONS = new Set<string>(Object.keys(AUDIT_ACTION_TABLE))
const SAFE_IDENTIFIER = /^[\w./:@-]{1,512}$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function optionalIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_IDENTIFIER.test(value) && hasNoLeakingPii(value)
    ? value
    : undefined
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return isFiniteNumber(value) ? value : undefined
}

function sanitizeImportedMemory(value: unknown): Memory | undefined {
  if (!isRecord(value)) return undefined
  const {
    id,
    scope,
    type,
    text,
    tags,
    importance,
    createdAt,
    updatedAt,
    lastAccessedAt,
    accessCount,
    version,
    status,
    pinned,
    provenance,
  } = value
  if (
    typeof id !== "string" ||
    !SAFE_IDENTIFIER.test(id) ||
    typeof scope !== "string" ||
    !MEMORY_SCOPES.has(scope) ||
    typeof type !== "string" ||
    !MEMORY_TYPES.has(type) ||
    typeof text !== "string" ||
    !Array.isArray(tags) ||
    !tags.every((tag) => typeof tag === "string" && tag.length <= 128) ||
    !isFiniteNumber(importance) ||
    importance < 1 ||
    importance > 10 ||
    !isFiniteNumber(createdAt) ||
    !isFiniteNumber(updatedAt) ||
    !isFiniteNumber(lastAccessedAt) ||
    !isFiniteNumber(accessCount) ||
    accessCount < 0 ||
    !isFiniteNumber(version) ||
    version < 1 ||
    typeof status !== "string" ||
    !MEMORY_STATUSES.has(status) ||
    typeof pinned !== "boolean" ||
    typeof provenance !== "string" ||
    !MEMORY_PROVENANCE.has(provenance)
  ) {
    return undefined
  }
  const characterId = optionalIdentifier(value.characterId)
  const projectId = optionalIdentifier(value.projectId)
  const agentId = optionalIdentifier(value.agentId)
  if (
    (scope === "workspace" && !projectId) ||
    (scope === "character" && !characterId) ||
    (scope === "agent" && !agentId)
  ) {
    return undefined
  }
  const redacted = redactText(text).redacted.trim()
  if (!redacted || !hasNoLeakingPii(redacted)) return undefined
  const row: Memory = {
    id,
    scope: scope as Memory["scope"],
    type: type as Memory["type"],
    text: redacted,
    tags: [...new Set(tags)],
    importance,
    createdAt,
    updatedAt,
    lastAccessedAt,
    accessCount,
    version,
    status: status as Memory["status"],
    pinned,
    provenance: provenance as Memory["provenance"],
    ...(characterId ? { characterId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(agentId ? { agentId } : {}),
  }
  const stringFields = [
    "branch",
    "pathPattern",
    "key",
    "vectorDocId",
    "supersededById",
    "sourceSessionId",
    "sourceMessageId",
    "sourcePluginId",
  ] as const
  for (const field of stringFields) {
    const safe = optionalIdentifier(value[field])
    if (safe) row[field] = safe
  }
  // Guard rather than a literal union so a new channel cannot silently be
  // dropped on import again — `selection` was, for exactly that reason.
  if (isMemorySourceChannel(value.sourceChannel)) {
    row.sourceChannel = value.sourceChannel
  }
  if (value.evidenceState === "legacy" || value.evidenceState === "supported") {
    row.evidenceState = value.evidenceState
  }
  if (
    value.reviewStatus === "unreviewed" ||
    value.reviewStatus === "verified" ||
    value.reviewStatus === "conflict"
  ) {
    row.reviewStatus = value.reviewStatus
  }
  if (
    value.contaminationState === "clean" ||
    value.contaminationState === "external-context" ||
    value.contaminationState === "unknown"
  ) {
    row.contaminationState = value.contaminationState
  }
  if (value.sensitivity === "normal" || value.sensitivity === "sensitive") {
    row.sensitivity = value.sensitivity
  }
  if (value.sensitivity === "unknown") row.sensitivity = "unknown"
  if (
    value.staleness === "unknown" ||
    value.staleness === "fresh" ||
    value.staleness === "stale" ||
    value.staleness === "expired"
  ) {
    row.staleness = value.staleness
  }
  if (
    value.trustState === "trusted" ||
    value.trustState === "untrusted" ||
    value.trustState === "quarantined"
  ) {
    row.trustState = value.trustState
  }
  if (value.confidence === null) row.confidence = null
  else if (isFiniteNumber(value.confidence) && value.confidence >= 0 && value.confidence <= 1) {
    row.confidence = value.confidence
  }
  if (value.expiresAt === null) row.expiresAt = null
  else {
    const expiresAt = optionalFiniteNumber(value.expiresAt)
    if (expiresAt !== undefined) row.expiresAt = expiresAt
  }
  for (const field of ["sourceRevision", "evidenceHash"] as const) {
    const safe = optionalIdentifier(value[field])
    if (safe) row[field] = safe
  }
  if (isRecord(value.extractor)) {
    const provider = optionalIdentifier(value.extractor.provider)
    const model = optionalIdentifier(value.extractor.model)
    const promptVersion = optionalIdentifier(value.extractor.promptVersion)
    if (provider && model && promptVersion) row.extractor = { provider, model, promptVersion }
  }
  if (isRecord(value.retrievalFeedback)) {
    const positive = value.retrievalFeedback.positive
    const negative = value.retrievalFeedback.negative
    const lastFeedbackAt = optionalFiniteNumber(value.retrievalFeedback.lastFeedbackAt)
    if (isFiniteNumber(positive) && positive >= 0 && isFiniteNumber(negative) && negative >= 0) {
      row.retrievalFeedback = {
        positive,
        negative,
        ...(lastFeedbackAt !== undefined ? { lastFeedbackAt } : {}),
      }
    }
  }
  if (typeof value.scopeRationale === "string") {
    const scopeRationale = redactText(value.scopeRationale).redacted.trim()
    if (scopeRationale && hasNoLeakingPii(scopeRationale)) row.scopeRationale = scopeRationale
  }
  if (Array.isArray(value.conflictWithIds)) {
    row.conflictWithIds = value.conflictWithIds.flatMap((item) => {
      const safe = optionalIdentifier(item)
      return safe ? [safe] : []
    })
  }
  const invalidatedAt = optionalFiniteNumber(value.invalidatedAt)
  if (invalidatedAt !== undefined) row.invalidatedAt = invalidatedAt
  // Project-claim descriptors travel; the validation verdict does not. See the
  // matching note in `sanitizeImportedEvidence` — `validatedAt` is a claim about
  // sources that may not have come with this package, so it is left unset and
  // re-derived by the re-check sweep.
  if (isProjectMemoryKind(value.projectMemoryKind)) {
    row.projectMemoryKind = value.projectMemoryKind
  }
  const observedAt = optionalFiniteNumber(value.observedAt)
  if (observedAt !== undefined) row.observedAt = observedAt
  // Revision history travels with the memory it belongs to. A snapshot is only
  // accepted in its canonical shape (invalidated, superseded by its owner), so
  // an imported row cannot pose as live history of some other memory; one that
  // does not fit is kept as an ordinary archived row instead.
  const revisionOf = optionalIdentifier(value.revisionOf)
  if (revisionOf && row.status === "invalidated" && row.supersededById === revisionOf) {
    row.revisionOf = revisionOf
    if (isMemoryRevisionReason(value.revisionReason)) row.revisionReason = value.revisionReason
  }
  const revisedAt = optionalFiniteNumber(value.revisedAt)
  if (revisedAt !== undefined) row.revisedAt = revisedAt
  const compactedAt = optionalFiniteNumber(value.compactedAt)
  if (compactedAt !== undefined) row.compactedAt = compactedAt
  // `beliefInputs` is derived from evidence and is recomputed by the next
  // evidence change; importing a stale copy would be a claim about evidence
  // that may not have come with this package, the same reason `validatedAt`
  // is dropped above.
  return row
}

function sanitizeImportedEvidence(value: unknown): MemoryEvidence | undefined {
  if (!isRecord(value)) return undefined
  const id = optionalIdentifier(value.id)
  const sourceId = optionalIdentifier(value.sourceId)
  if (
    !id ||
    !sourceId ||
    typeof value.kind !== "string" ||
    !EVIDENCE_KINDS.has(value.kind) ||
    typeof value.contaminationState !== "string" ||
    !["clean", "external-context", "unknown"].includes(value.contaminationState) ||
    typeof value.reviewed !== "boolean" ||
    !isFiniteNumber(value.createdAt)
  ) {
    return undefined
  }
  return {
    id,
    kind: value.kind as MemoryEvidence["kind"],
    sourceId,
    contaminationState: value.contaminationState as MemoryEvidence["contaminationState"],
    reviewed: value.reviewed,
    createdAt: value.createdAt,
    ...(value.sourceRole === "user" ||
    value.sourceRole === "assistant" ||
    value.sourceRole === "tool" ||
    value.sourceRole === "system"
      ? { sourceRole: value.sourceRole }
      : {}),
    ...(optionalIdentifier(value.memoryId) ? { memoryId: optionalIdentifier(value.memoryId) } : {}),
    ...(optionalIdentifier(value.sessionId)
      ? { sessionId: optionalIdentifier(value.sessionId) }
      : {}),
    ...(optionalIdentifier(value.messageId)
      ? { messageId: optionalIdentifier(value.messageId) }
      : {}),
    ...(optionalIdentifier(value.excerptHash)
      ? { excerptHash: optionalIdentifier(value.excerptHash) }
      : {}),
    // Descriptive fields travel; VERDICTS do not. `validationState` and
    // `validatedAt` say "we checked this against the messages on that machine at
    // that moment", which a restore cannot vouch for — a partial or merged
    // import can easily land a claim whose sources did not come with it. Leaving
    // them unset means the row reads as `"unvalidated"` and the re-check sweep
    // re-derives the truth against whatever actually got restored, instead of
    // this claim being injected at full support on an imported promise.
    ...(isMemoryValidationStrategy(value.validationStrategy)
      ? { validationStrategy: value.validationStrategy }
      : {}),
    ...(optionalFiniteNumber(value.sourceRevision) !== undefined
      ? { sourceRevision: optionalFiniteNumber(value.sourceRevision) }
      : {}),
  }
}

/**
 * Validate a `MemoryJobCheckpoint` sub-object field by field.
 *
 * Dropping it on import is not neutral: without a checkpoint the job falls back
 * to the legacy trailing-`:<n>` of its dedupe key, which resolves to a message
 * COUNT rather than an id window. Every dedupe key this codebase writes still
 * ends in that count, so the fallback stays correct — but a partially-valid
 * checkpoint must never survive, or the job would resolve against ids that were
 * never verified.
 */
function sanitizeImportedJobCheckpoint(value: unknown): MemoryJobCheckpoint | undefined {
  if (!isRecord(value)) return undefined
  const firstMessageId = optionalIdentifier(value.firstMessageId)
  const lastMessageId = optionalIdentifier(value.lastMessageId)
  const transcriptRevision = optionalFiniteNumber(value.transcriptRevision)
  const messageCount = optionalFiniteNumber(value.messageCount)
  if (
    !firstMessageId ||
    !lastMessageId ||
    transcriptRevision === undefined ||
    transcriptRevision < 0 ||
    messageCount === undefined ||
    !Number.isSafeInteger(messageCount) ||
    messageCount <= 0
  ) {
    return undefined
  }
  return { transcriptRevision, firstMessageId, lastMessageId, messageCount }
}

function sanitizeImportedJob(value: unknown): MemoryJob | undefined {
  if (!isRecord(value)) return undefined
  const id = optionalIdentifier(value.id)
  const dedupeKey = optionalIdentifier(value.dedupeKey)
  if (
    !id ||
    !dedupeKey ||
    typeof value.kind !== "string" ||
    !JOB_KINDS.has(value.kind) ||
    typeof value.status !== "string" ||
    !JOB_STATUSES.has(value.status) ||
    typeof value.scope !== "string" ||
    !MEMORY_SCOPES.has(value.scope) ||
    typeof value.provenance !== "string" ||
    !MEMORY_PROVENANCE.has(value.provenance) ||
    !Array.isArray(value.evidenceIds) ||
    !isFiniteNumber(value.queuedAt) ||
    !isFiniteNumber(value.retryCount) ||
    value.retryCount < 0
  ) {
    return undefined
  }
  const evidenceIds = value.evidenceIds.flatMap((item) => {
    const safe = optionalIdentifier(item)
    return safe ? [safe] : []
  })
  if (evidenceIds.length !== value.evidenceIds.length) return undefined
  const row: MemoryJob = {
    id,
    dedupeKey,
    kind: value.kind as MemoryJob["kind"],
    status: (value.status === "completed" ? "succeeded" : value.status) as MemoryJob["status"],
    scope: value.scope as MemoryJob["scope"],
    provenance: value.provenance as MemoryJob["provenance"],
    evidenceIds,
    queuedAt: value.queuedAt,
    retryCount: value.retryCount,
  }
  for (const field of [
    "sessionId",
    "projectId",
    "characterId",
    "agentId",
    "memoryId",
    "leaseOwner",
    "errorCode",
  ] as const) {
    const safe = optionalIdentifier(value[field])
    if (safe) row[field] = safe
  }
  for (const field of ["startedAt", "completedAt", "leaseExpiresAt", "nextAttemptAt"] as const) {
    const safe = optionalFiniteNumber(value[field])
    if (safe !== undefined) row[field] = safe
  }
  for (const field of [
    "heartbeatAt",
    "attempt",
    "maxAttempts",
    "cancellationRequestedAt",
  ] as const) {
    const safe = optionalFiniteNumber(value[field])
    if (safe !== undefined) row[field] = safe
  }
  const resultCode = optionalIdentifier(value.resultCode)
  if (resultCode) row.resultCode = resultCode
  const checkpoint = sanitizeImportedJobCheckpoint(value.checkpoint)
  if (checkpoint) row.checkpoint = checkpoint
  return row
}

function sanitizeImportedAudit(value: unknown): MemoryAuditEvent | undefined {
  if (!isRecord(value)) return undefined
  const id = optionalIdentifier(value.id)
  if (
    !id ||
    typeof value.action !== "string" ||
    !AUDIT_ACTIONS.has(value.action) ||
    !isFiniteNumber(value.createdAt)
  ) {
    return undefined
  }
  const reason = optionalIdentifier(value.reason) ?? "imported"
  const metadata: MemoryAuditEvent["metadata"] = isRecord(value.metadata)
    ? (Object.fromEntries(
        Object.entries(value.metadata).filter(
          ([key, item]) =>
            SAFE_IDENTIFIER.test(key) &&
            (typeof item === "boolean" ||
              (typeof item === "number" && Number.isFinite(item)) ||
              (typeof item === "string" && SAFE_IDENTIFIER.test(item) && hasNoLeakingPii(item)))
        )
      ) as Record<string, string | number | boolean>)
    : undefined
  return {
    id,
    action: value.action as MemoryAuditEvent["action"],
    reason,
    createdAt: value.createdAt,
    ...(optionalIdentifier(value.memoryId) ? { memoryId: optionalIdentifier(value.memoryId) } : {}),
    ...(optionalIdentifier(value.sessionId)
      ? { sessionId: optionalIdentifier(value.sessionId) }
      : {}),
    ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
  }
}

interface MappedRowArgs<T extends { id: string }> {
  row: T
  table: { get(id: string): Promise<T | undefined>; put(row: T): Promise<unknown> }
  kind: string
  idPrefix: string
  opts: ImportOptions
  summary: ImportSummary
}

async function applyMappedRow<T extends { id: string }>(
  args: MappedRowArgs<T>
): Promise<string | undefined> {
  const { table, kind, idPrefix, opts, summary } = args
  const row = ownRow(args.row)
  const existing = await table.get(row.id)
  if (!existing) {
    await table.put(row)
    incrementCounter(summary.added, kind)
    return row.id
  }
  if (opts.mergeStrategy === "skip") {
    incrementCounter(summary.skipped, kind)
    return undefined
  }
  if (opts.mergeStrategy === "overwrite") {
    await table.put(row)
    incrementCounter(summary.overwritten, kind)
    return row.id
  }
  const id = newRowId(idPrefix)
  await table.put({ ...row, id })
  incrementCounter(summary.added, kind)
  return id
}

function incrementCounter(target: Record<string, number>, key: string): void {
  target[key] = (target[key] ?? 0) + 1
}

function incrementCounterBy(target: Record<string, number>, key: string, amount: number): void {
  target[key] = (target[key] ?? 0) + amount
}

/** A backup row never names a blob: its pointer would belong to another database. */
function withoutProviderSecretsRef<T extends object>(row: T): T {
  if (!(PROVIDER_SECRETS_REF_FIELD in row)) return row
  const copy = { ...row } as Record<string, unknown>
  delete copy[PROVIDER_SECRETS_REF_FIELD]
  return copy as T
}
