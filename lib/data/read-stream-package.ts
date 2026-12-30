/** Bridges authenticated v4 records into the restore pipeline (buffered preview and true streaming apply). */
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import {
  AUTHORED_CONTENT_TABLES,
  remapAuthoredReferences,
  type AuthoredContentTable,
  type AuthoredIdMaps,
} from "./authored-content"
import { restoreConversationSettings } from "./conversation-settings-backup"
import { readBackupStream } from "./stream-format"
import {
  BackupSourceCollector,
  prepareMessageMediaBackup,
  prepareSessionAssetBackup,
  restoreSessionAssetBackup,
  type MessageMediaBackupRow,
  type SessionAssetSourceChunk,
} from "./session-assets-backup"
import {
  applyBackupSectionSlice,
  applyCollection,
  createRestoreRelations,
  applyKeyedCollection,
  applyMessagesBatch,
  finalizeRestoredMessageAndSessionRefs,
  IMPORT_BATCH_SIZE,
  mergeImportSummary,
  type ApplyBackupExtras,
  type DeferredMessageRefPatch,
} from "./apply-package"
import { withBackupLock } from "./backup-write-lock"
import { newRowId } from "@/lib/db/row-id"
import { CopyCandidates, planRestoreCopies, remapToCopies } from "./restore-copies"
import { asPartialRestore, captureRestoreTarget } from "./restore-target"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import { getDb, type DatabaseScopeSnapshot, type SessionStateRow } from "@/lib/db/schema"
import { putMessageMedia } from "@/lib/db/message-media"
import type { PetAssetsBackupPort } from "@/types/modules/ports/pet-assets-backup"
import {
  emptyPetAppearanceRestore,
  finishPetAppearanceRestore,
  loadPetAssetsBackupPort,
  newPetAssetSourceCollector,
  restorePetAssetBatch,
} from "./pet-assets-restore"
import { collectMessageMediaHashes } from "@/lib/db/message-media-refs"
import { reconcileLibraryPins } from "@/lib/db/files-library-items"
import {
  collectReleasedTwinSourceOriginals,
  isTwinSourceOriginalKey,
  reconcileTwinSourceOriginals,
} from "@/lib/db/twin-source-originals"
import { invalidateStorageStatsCache } from "@/lib/storage/storage-manager"
import { invalidateBuiltInSeedState } from "@/lib/db/seed"
import { invalidateResidentCorpus } from "@/lib/chat/search/engine"
import { projectMcpToAllAgents } from "./sync-projection"
import type { SessionAsset } from "@/lib/db/session-assets"
import type { TwinSource } from "@cognia/plugin-contract/types/twin/index"
import {
  emptySummary,
  type BackupManifestV3,
  type BackupPackageV3,
  type BackupPayloadV3,
  type ImportOptions,
  type ImportSummary,
} from "./types"
import type { ProfilesExport } from "@cognia/provider-types/profile-migration"

const SHAPES: Record<
  keyof BackupPayloadV3,
  "rows" | "singleton" | "profiles" | "snapshots" | "binary"
> = {
  ...(Object.fromEntries(AUTHORED_CONTENT_TABLES.map((name) => [name, "rows"])) as Record<
    AuthoredContentTable,
    "rows"
  >),
  issueCounters: "rows",
  settings: "singleton",
  providerProfileStore: "profiles",
  ttsProviderKeys: "rows",
  workspaceApprovals: "rows",
  localStorageSnapshots: "snapshots",
  sessions: "rows",
  messages: "rows",
  sessionAssets: "rows",
  sessionAssetSourceChunks: "binary",
  messageMedia: "rows",
  messageMediaChunks: "binary",
  retrievalTombstones: "rows",
  sessionState: "rows",
  conversationOverrides: "rows",
  scheduledTasks: "rows",
  petState: "singleton",
  petCharacterBindings: "rows",
  petModels: "rows",
  petAssets: "rows",
  petAssetChunks: "binary",
  characters: "rows",
  skills: "rows",
  skillResources: "rows",
  teams: "rows",
  promptPresets: "rows",
  chatTemplates: "rows",
  documentTemplates: "rows",
  promptOverrides: "rows",
  promptOverrideRevisions: "rows",
  libraryItems: "rows",
  libraryFolders: "rows",
  libraryCollections: "rows",
  libraryAssets: "rows",
  wallpaperAssets: "rows",
  botDefinitions: "rows",
  botInstallations: "rows",
  siteProjects: "rows",
  siteVersions: "rows",
  siteResources: "rows",
  evalDatasets: "rows",
  evalCases: "rows",
  evalDatasetVersions: "rows",
  traceAnnotations: "rows",
  chatGoals: "rows",
  loops: "rows",
  agentPlans: "rows",
  workflowApps: "rows",
  mediaGenerationJobs: "rows",
  templateDefinitions: "rows",
  templatePackages: "rows",
  templateInstances: "rows",
  browserRecordings: "rows",
  mcpServers: "rows",
  mcpCredentialManifest: "rows",
  artifacts: "rows",
  artifactVersions: "rows",
  artifactPublications: "rows",
  artifactAppData: "rows",
  artifactAppDataSnapshots: "rows",
  canvasDocuments: "rows",
  canvasVersions: "rows",
  canvasComments: "rows",
  contextComments: "rows",
  canvasSessions: "rows",
  a2uiApps: "rows",
  a2uiTemplates: "rows",
  a2uiEventHistory: "rows",
  plugins: "rows",
  pluginPermissions: "rows",
  pluginReviews: "rows",
  pluginAnalytics: "rows",
  pluginInstallOrigins: "rows",
  pluginCogsets: "rows",
  pluginCogsetState: "rows",
  cogpackInstalls: "rows",
  twins: "rows",
  twinSources: "rows",
  twinChunks: "rows",
  twinProfile: "rows",
  twinDrafts: "rows",
  twinJobs: "rows",
  memories: "rows",
  memoryEvidence: "rows",
  memoryJobs: "rows",
  memoryAuditEvents: "rows",
  retrievalProfiles: "rows",
  retrievalEncryptedContent: "rows",
  retrievalProfileDeks: "rows",
}

export interface ReadStreamPackageResult {
  pkg: BackupPackageV3
  extras: Pick<ApplyBackupExtras, "attachmentSources" | "previewSources" | "petAssetSources">
}

/** SHA-256 of a zero-byte Blob (emits zero source chunks in backup streams). */
const EMPTY_BLOB_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

/** Cryptographic identity binding a confirmed apply pass to the exact previewed stream. */
export interface StreamIdentityDigest {
  traceId: string
  headerHash: string
  chainHash: string
  rowCount: number
  chunkChainHashes: string[]
}

export interface InspectedBackupStream {
  manifest: BackupManifestV3
  sectionCounts: Record<string, number>
  rowCount: number
  streamIdentity: StreamIdentityDigest
}

export { PartialBackupRestoreError } from "./restore-target"

/**
 * Thresholds above which preview switches to zero-buffering streaming mode. The
 * bytes are those of the file, so long text counts as much as images do.
 */
export const STREAM_PREVIEW_MAX_ROWS = 2_000
export const STREAM_PREVIEW_MAX_BYTES = 8 * 1024 * 1024

export type StreamPreviewResult =
  | ({ mode: "buffered" } & ReadStreamPackageResult & {
        sectionCounts: Record<string, number>
        streamIdentity: StreamIdentityDigest
      })
  | ({ mode: "streaming" } & InspectedBackupStream)

export interface ApplyBackupStreamExtras extends Omit<
  ApplyBackupExtras,
  "attachmentSources" | "previewSources" | "petAssetSources"
> {
  /** Skip the pre-flight authentication pass when the caller already verified the stream. */
  preAuthenticated?: boolean
  /** Cryptographic identity captured during preview; rejects file swap/mutation before writes. */
  expectedIdentity?: StreamIdentityDigest
  /** Pinned database scope captured at preview time; aborts if target switched. */
  expectedScope?: DatabaseScopeSnapshot
  /** Optional progress callback invoked after each streamed section batch commits. */
  onSectionProgress?: (progress: { section: string; processedRows: number }) => void
}

function makeStreamManifest(raw: {
  traceId: string
  exportedAt: string
  appVersion: string
  backend: BackupManifestV3["backend"]
  device?: BackupManifestV3["device"]
}): BackupManifestV3 {
  return {
    ...raw,
    version: "3.0",
    schemaVersion: 3,
    integrity: { algorithm: "SHA-256", checksum: "v4-authenticated-stream" },
  }
}

/**
 * Authenticate a v4 backup stream and count every section in O(1) memory
 * without retaining row payloads or binary blobs.
 */
export async function inspectBackupStream(
  source: AsyncIterable<Uint8Array>,
  passphrase?: string,
  onRows?: (section: string, rows: readonly unknown[]) => void
): Promise<InspectedBackupStream> {
  let manifest: BackupManifestV3 | undefined
  let rowCount = 0
  const sectionCounts: Record<string, number> = {}
  let profileManifestSeen = false
  let sawProfiles = false
  const seenSingletons = new Set<string>()
  const seenSnapshots = new Set<string>()
  let headerHash = ""
  let footerChainHash = ""
  const chunkChainHashes: string[] = []

  for await (const event of readBackupStream(source, {
    passphrase,
    onChainState: (state) => {
      if (state.kind === "header") headerHash = state.chainHash
      else if (state.kind === "chunk") chunkChainHashes.push(state.chainHash)
      else if (state.kind === "footer") footerChainHash = state.chainHash
    },
  })) {
    if (event.kind === "header") {
      manifest = makeStreamManifest(event.manifest)
      continue
    }
    if (event.kind !== "chunk") continue
    const { section, rows } = event
    if (!Object.hasOwn(SHAPES, section)) {
      throw new TypeError(`Unsupported backup section: ${section}`)
    }
    onRows?.(section, rows)
    const shape = SHAPES[section as keyof BackupPayloadV3]
    if (shape === "singleton") {
      if (rows.length > 1 || (rows.length && seenSingletons.has(section))) {
        throw new TypeError(`Duplicate singleton backup section: ${section}`)
      }
      if (rows.length) {
        seenSingletons.add(section)
        sectionCounts[section] = 1
        rowCount += 1
      }
    } else if (shape === "profiles") {
      sawProfiles = true
      for (const row of rows) {
        const entry = row as { document: string; value: unknown }
        if (!entry || typeof entry !== "object") {
          throw new TypeError("Invalid profile backup document")
        }
        if (entry.document === "manifest") {
          if (profileManifestSeen || !entry.value || typeof entry.value !== "object") {
            throw new TypeError("Invalid profile backup manifest")
          }
          profileManifestSeen = true
        } else if (
          entry.document !== "providerProfile" &&
          entry.document !== "deploymentProfile" &&
          entry.document !== "transportProfile"
        ) {
          throw new TypeError("Unsupported profile backup document")
        }
      }
      sectionCounts[section] = (sectionCounts[section] ?? 0) + rows.length
      rowCount += rows.length
    } else if (shape === "snapshots") {
      for (const row of rows) {
        const entry = row as { key: string; snapshot: unknown }
        if (!entry || typeof entry.key !== "string" || seenSnapshots.has(entry.key)) {
          throw new TypeError("Invalid or duplicate local storage snapshot")
        }
        seenSnapshots.add(entry.key)
      }
      sectionCounts[section] = (sectionCounts[section] ?? 0) + rows.length
      rowCount += rows.length
    } else {
      sectionCounts[section] = (sectionCounts[section] ?? 0) + rows.length
      rowCount += rows.length
    }
  }
  if (!manifest || (sawProfiles && !profileManifestSeen)) {
    throw new TypeError("Backup stream is incomplete")
  }
  return {
    manifest,
    sectionCounts,
    rowCount,
    streamIdentity: {
      traceId: manifest.traceId,
      headerHash,
      chainHash: footerChainHash,
      rowCount,
      chunkChainHashes,
    },
  }
}

/**
 * Preview a v4 backup stream: buffers small backups into a preview package, and
 * automatically sheds row/binary buffers into zero-buffering streaming mode as
 * soon as the row count or the bytes read cross the preview budget.
 */
export async function readStreamForPreview(
  source: AsyncIterable<Uint8Array>,
  passphrase?: string,
  limits: { maxRows?: number; maxBytes?: number } = {}
): Promise<StreamPreviewResult> {
  const maxRows = limits.maxRows ?? STREAM_PREVIEW_MAX_ROWS
  const maxBytes = limits.maxBytes ?? STREAM_PREVIEW_MAX_BYTES
  let payload: Record<string, unknown> | null = Object.create(null)
  let attachmentSources: BackupSourceCollector | null = new BackupSourceCollector()
  let previewSources: BackupSourceCollector | null = new BackupSourceCollector()
  let petAssetSources: BackupSourceCollector | null = newPetAssetSourceCollector()
  let profiles: ProfilesExport | undefined
  let manifest: BackupManifestV3 | undefined
  let profileManifestSeen = false
  let sawProfiles = false
  let streamingOnly = false
  let rowCount = 0
  let bytesRead = 0
  const sectionCounts: Record<string, number> = {}
  const seenSingletons = new Set<string>()
  const seenSnapshots = new Set<string>()
  let headerHash = ""
  let footerChainHash = ""
  const chunkChainHashes: string[] = []

  const counted = async function* () {
    for await (const bytes of source) {
      bytesRead += bytes.byteLength
      yield bytes
    }
  }

  const dropBuffers = () => {
    if (streamingOnly) return
    streamingOnly = true
    payload = null
    attachmentSources = null
    previewSources = null
    petAssetSources = null
    profiles = undefined
  }

  for await (const event of readBackupStream(counted(), {
    passphrase,
    onChainState: (state) => {
      if (state.kind === "header") headerHash = state.chainHash
      else if (state.kind === "chunk") chunkChainHashes.push(state.chainHash)
      else if (state.kind === "footer") footerChainHash = state.chainHash
    },
  })) {
    if (event.kind === "header") {
      manifest = makeStreamManifest(event.manifest)
      continue
    }
    if (event.kind !== "chunk") continue
    const { section, rows } = event
    if (!Object.hasOwn(SHAPES, section)) {
      throw new TypeError(`Unsupported backup section: ${section}`)
    }
    const shape = SHAPES[section as keyof BackupPayloadV3]
    rowCount += rows.length
    if (rowCount > maxRows || bytesRead > maxBytes) dropBuffers()

    if (shape === "binary") {
      sectionCounts[section] = (sectionCounts[section] ?? 0) + rows.length
      if (!streamingOnly) {
        const collector =
          section === "sessionAssetSourceChunks"
            ? attachmentSources!
            : section === "petAssetChunks"
              ? petAssetSources!
              : previewSources!
        for (const row of rows) collector.append(row as SessionAssetSourceChunk)
      }
    } else if (shape === "singleton") {
      if (rows.length > 1 || (rows.length && seenSingletons.has(section))) {
        throw new TypeError(`Duplicate singleton backup section: ${section}`)
      }
      if (rows.length) {
        seenSingletons.add(section)
        sectionCounts[section] = 1
        if (payload) payload[section] = rows[0]
      }
    } else if (shape === "profiles") {
      sawProfiles = true
      sectionCounts[section] = (sectionCounts[section] ?? 0) + rows.length
      if (!streamingOnly) {
        profiles ??= {
          schemaVersion: 0,
          profileVersion: 0,
          providerProfiles: [],
          deploymentProfiles: [],
          transportProfiles: [],
          legacyAliases: {},
        }
      }
      for (const row of rows) {
        const entry = row as { document: string; value: unknown }
        if (!entry || typeof entry !== "object") {
          throw new TypeError("Invalid profile backup document")
        }
        if (entry.document === "manifest") {
          if (profileManifestSeen || !entry.value || typeof entry.value !== "object") {
            throw new TypeError("Invalid profile backup manifest")
          }
          profileManifestSeen = true
          if (profiles) {
            const value = entry.value as { schemaVersion: number; profileVersion: number }
            profiles.schemaVersion = value.schemaVersion
            profiles.profileVersion = value.profileVersion
          }
        } else {
          const field = {
            providerProfile: "providerProfiles",
            deploymentProfile: "deploymentProfiles",
            transportProfile: "transportProfiles",
          }[entry.document]
          if (!field) throw new TypeError("Unsupported profile backup document")
          if (profiles) (profiles[field as "providerProfiles"] as unknown[]).push(entry.value)
        }
      }
      if (payload && profiles) payload[section] = profiles
    } else if (shape === "snapshots") {
      sectionCounts[section] = (sectionCounts[section] ?? 0) + rows.length
      const snapshots = payload
        ? ((payload[section] ??= Object.create(null)) as Record<string, unknown>)
        : null
      for (const row of rows) {
        const entry = row as { key: string; snapshot: unknown }
        if (!entry || typeof entry.key !== "string" || seenSnapshots.has(entry.key)) {
          throw new TypeError("Invalid or duplicate local storage snapshot")
        }
        seenSnapshots.add(entry.key)
        if (snapshots) snapshots[entry.key] = entry.snapshot
      }
    } else {
      sectionCounts[section] = (sectionCounts[section] ?? 0) + rows.length
      if (payload) {
        const target = (payload[section] ??= []) as unknown[]
        for (const row of rows) target.push(row)
      }
    }
  }

  if (!manifest || (sawProfiles && !profileManifestSeen)) {
    throw new TypeError("Backup stream is incomplete")
  }
  const streamIdentity: StreamIdentityDigest = {
    traceId: manifest.traceId,
    headerHash,
    chainHash: footerChainHash,
    rowCount,
    chunkChainHashes,
  }
  if (streamingOnly || !payload) {
    return { mode: "streaming", manifest, sectionCounts, rowCount, streamIdentity }
  }
  if (profiles) {
    for (const deployment of profiles.deploymentProfiles) {
      if (deployment.legacyProviderId) {
        profiles.legacyAliases[deployment.legacyProviderId] = deployment.id
      }
    }
  }
  return {
    mode: "buffered",
    pkg: { version: "3.0", manifest, payload },
    extras: {
      attachmentSources: attachmentSources!.finish(),
      previewSources: previewSources!.finish(),
      petAssetSources: petAssetSources!.finish(),
    },
    sectionCounts,
    streamIdentity,
  }
}

const AUTHORED_SECTION_SET = new Set<string>([...AUTHORED_CONTENT_TABLES, "issueCounters"])
/** Sections referencing session IDs that must not flush before `sessions` have streamed. */
const SESSION_DEPENDENT_SECTIONS = new Set<string>([
  "chatGoals",
  "loops",
  "agentPlans",
  "traceAnnotations",
  "mediaGenerationJobs",
])
const SECTION_DEPENDENCIES: ReadonlyMap<string, string[]> = new Map([
  ["siteVersions", ["siteProjects"]],
  ["siteResources", ["siteProjects"]],
  ["evalCases", ["evalDatasets"]],
  ["evalDatasetVersions", ["evalDatasets", "evalCases"]],
  ["traceAnnotations", ["evalDatasets", "evalCases"]],
])
const BUNDLED_RELATIONAL_SECTIONS = new Set<string>([
  "promptOverrides",
  "promptOverrideRevisions",
  "artifactPublications",
  "artifactAppData",
  "artifactAppDataSnapshots",
  "petState",
  "petCharacterBindings",
  "petModels",
  "plugins",
  "pluginPermissions",
  "pluginReviews",
  "pluginAnalytics",
  "pluginInstallOrigins",
  "pluginCogsets",
  "pluginCogsetState",
  "cogpackInstalls",
  "twins",
  "twinSources",
  "twinProfile",
  "twinDrafts",
  "twinJobs",
  "memories",
  "memoryEvidence",
  "memoryJobs",
  "memoryAuditEvents",
  "retrievalProfiles",
  "retrievalProfileDeks",
  "retrievalTombstones",
  "libraryItems",
  "libraryFolders",
  "libraryAssets",
  "wallpaperAssets",
  "mediaGenerationJobs",
])

/**
 * True per-section streaming v4 importer.
 *
 * Authenticates the full SHA-256 chain before mutating Dexie, then streams
 * high-volume tables (`messages`, `sessions`, `sessionState`, `canvasVersions`,
 * `artifactVersions`, `twinChunks`, `evalCases`, `a2uiEventHistory`,
 * `retrievalEncryptedContent`, binary media/assets, and standalone core tables)
 * directly to Dexie in bounded 500-row / per-blob batches without buffering the
 * whole database in RAM.
 */
export async function applyBackupStreamPackage(
  sourceFactory: () => AsyncIterable<Uint8Array>,
  opts: ImportOptions,
  extras: ApplyBackupStreamExtras = {}
): Promise<ImportSummary> {
  const dbScope = extras.expectedScope ?? captureRestoreTarget()
  dbScope.assertActive()
  const passphrase = opts.retrievalDekPassphrase
  let manifest: BackupManifestV3
  let expectedIdentity: StreamIdentityDigest | undefined = extras.expectedIdentity

  // Authenticate the full stream before any write unless pre-authenticated without
  // an identity check. When `expectedIdentity` is provided (preview -> confirm),
  // verify the reopened stream still matches the previewed file BEFORE writing.
  // A "duplicate" restore needs this pass either way: a row can come before the
  // one it names, so every id has to be known before the first row is written.
  const candidates = new CopyCandidates()
  const duplicating = opts.mergeStrategy === "duplicate"
  if (!extras.preAuthenticated || extras.expectedIdentity || duplicating) {
    const inspected = await inspectBackupStream(
      sourceFactory(),
      passphrase,
      duplicating ? (section, rows) => candidates.add(section, rows) : undefined
    )
    dbScope.assertActive()
    if (extras.expectedIdentity) {
      const a = extras.expectedIdentity
      const b = inspected.streamIdentity
      if (
        a.traceId !== b.traceId ||
        a.headerHash !== b.headerHash ||
        a.chainHash !== b.chainHash ||
        a.rowCount !== b.rowCount ||
        a.chunkChainHashes.length !== b.chunkChainHashes.length
      ) {
        throw new Error("Backup stream content changed since preview")
      }
    }
    expectedIdentity = inspected.streamIdentity
    manifest = inspected.manifest
  } else {
    manifest = makeStreamManifest({
      traceId: "stream",
      exportedAt: new Date().toISOString(),
      appVersion: "0.1.0",
      backend: "web-dexie",
    })
  }

  const db = getDb()
  return withBackupLock(`db-op:${db.name}`, async () => {
    dbScope.assertActive()
    const summary = emptySummary()
    let activeSection: string | undefined
    const shell = (payload: BackupPayloadV3): BackupPackageV3 => ({
      version: "3.0",
      manifest,
      payload,
    })

    const authoredBuf: Record<string, unknown[]> = {}
    let authoredFlushed = false
    const authoredMaps: AuthoredIdMaps = {}
    const deferredBundles: Record<string, unknown> = Object.create(null)
    let profiles: ProfilesExport | undefined
    const snapshots: Record<string, unknown> = Object.create(null)
    let hasSnapshots = false

    const copies = await planRestoreCopies(db, candidates, opts)
    const sessionMapping = new Map<string, string>(copies.ids("sessions"))
    const skippedSessionIds = new Set<string>()
    const restoredSessionIds = new Set<string>()
    const exportedSessionIds = new Set<string>()
    const messageIdMap = copies.ids("messages")
    const deferredMessagePatches: DeferredMessageRefPatch[] = []
    const allowedMediaHashes = new Set<string>()
    const libraryMediaHashes = new Set<string>()
    const twinOriginalHashes = new Set<string>()
    let importedAnySessionsOrMessages = false
    let hadTwinSources = false
    let hadLibraryItemsOrAssets = false
    let sessionsSeen = false

    // Streaming per-blob collectors for session assets and message media.
    const pendingSessionAssets: SessionAsset[] = []
    let activeAssetHash: string | null = null
    let activeAssetCollector: BackupSourceCollector | null = null
    // Content hashes already committed to `db.messageMedia` as `original:${hash}`
    // earlier in this restore so later assets sharing the same hash can reuse them.
    const persistedAssetHashes = new Set<string>()

    const pendingMediaRows: MessageMediaBackupRow[] = []
    let activeMediaCollector = new BackupSourceCollector()
    const completedMediaHashes = new Set<string>()
    const completedMediaBlobs = new Map<string, Blob>()
    // Variant content hashes already persisted to `db.messageMedia` earlier in
    // this restore so deduplicated shared blobs/thumbs stay reachable in O(1) RAM.
    const persistedMediaVariants = new Map<
      string,
      { rowHash: string; field: "blob" | "thumbBlob" | "originalBlob" }
    >()
    let currentMediaVariantHash: string | null = null

    const assertScope = () => {
      dbScope.assertActive()
      if (getDb() !== db) {
        throw new Error("Database target changed during backup restore")
      }
    }

    const flushAuthoredIfReady = async () => {
      if (authoredFlushed) return
      const keys = Object.keys(authoredBuf)
      if (keys.length === 0) {
        authoredFlushed = true
        return
      }
      assertScope()
      authoredFlushed = true
      activeSection = "authored"
      const part = await applyBackupSectionSlice(
        db,
        shell(authoredBuf as BackupPayloadV3),
        opts,
        { ...extras, expectedScope: dbScope, storage: null, projectMcp: async () => [] },
        { copies, sessionMapping, skippedSessionIds }
      )
      mergeImportSummary(summary, part.summary)
      // Later sections (sessions above all) point at the ids these rows got:
      // under "duplicate" a copied project is not the one the backup named.
      Object.assign(authoredMaps, part.authoredMaps, { sessions: sessionMapping })
      for (const k of keys) delete authoredBuf[k]
    }

    const flushReadySessionAssets = async (forceAll: boolean) => {
      if (!opts.includeSessions) {
        pendingSessionAssets.length = 0
        activeAssetHash = null
        activeAssetCollector = null
        return
      }
      // Drop any assets belonging to tombstoned/skipped parent sessions.
      if (skippedSessionIds.size > 0 && pendingSessionAssets.length > 0) {
        for (let i = pendingSessionAssets.length - 1; i >= 0; i -= 1) {
          if (skippedSessionIds.has(pendingSessionAssets[i]!.sessionId)) {
            pendingSessionAssets.splice(i, 1)
          }
        }
      }

      const commitAssets = async (assets: SessionAsset[], sources: ReadonlyMap<string, Blob>) => {
        if (assets.length === 0) return
        assertScope()
        activeSection = "sessionAssets"
        const prepared = await prepareSessionAssetBackup(
          assets,
          undefined,
          exportedSessionIds,
          sources
        )
        // Include `db.sessions`, `db.memoryEvidence`, and `db.memories` alongside
        // media tables because `restoreSessionAssetBackup` verifies parent sessions
        // and revokes claims on changed attachments.
        await db.transaction(
          "rw",
          [db.sessions, db.messageMedia, db.messageMediaRefs, db.memoryEvidence, db.memories],
          () => restoreSessionAssetBackup(prepared, sessionMapping, opts.mergeStrategy, db)
        )
        for (const asset of assets) {
          if (asset.sourceRetained !== false) {
            persistedAssetHashes.add(asset.contentHash)
          }
        }
      }

      if (activeAssetHash && activeAssetCollector) {
        const finishedSources = activeAssetCollector.finish()
        const matching = pendingSessionAssets.filter(
          (asset) => asset.sourceRetained !== false && asset.contentHash === activeAssetHash
        )
        if (matching.length > 0) {
          await commitAssets(matching, finishedSources)
          for (const done of matching) {
            const idx = pendingSessionAssets.indexOf(done)
            if (idx >= 0) pendingSessionAssets.splice(idx, 1)
          }
        }
        activeAssetHash = null
        activeAssetCollector = null
      }

      // Restore any pending assets that need no additional chunks: metadata-only
      // (`sourceRetained === false`), 0-byte files (which emit zero chunks), or
      // assets reusing a deduplicated hash already committed earlier.
      if (pendingSessionAssets.length > 0) {
        const readyAssets: SessionAsset[] = []
        const readySources = new Map<string, Blob>()
        for (const asset of pendingSessionAssets) {
          if (asset.sourceRetained === false) {
            readyAssets.push(asset)
            continue
          }
          if (asset.byteSize === 0 && asset.contentHash === EMPTY_BLOB_SHA256) {
            readySources.set(asset.contentHash, new Blob([]))
            readyAssets.push(asset)
            continue
          }
          if (persistedAssetHashes.has(asset.contentHash)) {
            if (!readySources.has(asset.contentHash)) {
              const existing = await db.messageMedia.get(`original:${asset.contentHash}`)
              if (existing?.blob instanceof Blob && existing.blob.size === asset.byteSize) {
                readySources.set(asset.contentHash, existing.blob)
              }
            }
            if (readySources.has(asset.contentHash)) {
              readyAssets.push(asset)
            }
          }
        }
        if (readyAssets.length > 0) {
          await commitAssets(readyAssets, readySources)
          for (const done of readyAssets) {
            const idx = pendingSessionAssets.indexOf(done)
            if (idx >= 0) pendingSessionAssets.splice(idx, 1)
          }
        }
      }

      if (forceAll && pendingSessionAssets.length > 0) {
        // Never silently drop assets whose binary source was missing at EOF.
        throw new Error("session_asset_backup_source_incomplete")
      }
    }

    const finalizeCurrentMediaVariant = () => {
      if (!currentMediaVariantHash) return
      const finished = activeMediaCollector.finish()
      const blob = finished.get(currentMediaVariantHash)
      if (blob) {
        completedMediaBlobs.set(currentMediaVariantHash, blob)
        completedMediaHashes.add(currentMediaVariantHash)
      }
      activeMediaCollector = new BackupSourceCollector()
      currentMediaVariantHash = null
    }

    const isZeroByteMediaVariant = (row: MessageMediaBackupRow, variantHash: string): boolean => {
      if (variantHash !== EMPTY_BLOB_SHA256) return false
      if (row.blobHash === variantHash && row.byteSize === 0) return true
      if (row.thumbHash === variantHash && row.thumbByteSize === 0) return true
      if (row.originalHash === variantHash && row.originalByteSize === 0) return true
      return false
    }

    const resolveMediaVariantBlob = async (
      row: MessageMediaBackupRow,
      variantHash: string
    ): Promise<Blob | undefined> => {
      const buffered = completedMediaBlobs.get(variantHash)
      if (buffered) return buffered
      if (isZeroByteMediaVariant(row, variantHash)) return new Blob([])
      const persisted = persistedMediaVariants.get(variantHash)
      if (!persisted) return undefined
      const stored = await db.messageMedia.get(persisted.rowHash)
      const blob = stored?.[persisted.field]
      return blob instanceof Blob ? blob : undefined
    }

    const flushReadyMediaRows = async (forceAll: boolean) => {
      if (forceAll) finalizeCurrentMediaVariant()
      const remaining: MessageMediaBackupRow[] = []
      for (const row of pendingMediaRows) {
        const wanted =
          opts.includeSessions ||
          allowedMediaHashes.has(row.hash) ||
          libraryMediaHashes.has(row.hash) ||
          twinOriginalHashes.has(row.hash)
        if (!wanted) continue
        const requiredVariants = [row.blobHash, row.thumbHash, row.originalHash].filter(
          (v): v is string => Boolean(v)
        )
        const allReady = requiredVariants.every(
          (v) =>
            completedMediaHashes.has(v) ||
            persistedMediaVariants.has(v) ||
            isZeroByteMediaVariant(row, v)
        )
        if (!allReady && !forceAll) {
          remaining.push(row)
          continue
        }
        if (!allReady && forceAll) {
          // Never silently drop a wanted media row whose binary source never arrived.
          throw new Error("message_media_backup_source_incomplete")
        }
        const rowSources = new Map<string, Blob>()
        for (const v of requiredVariants) {
          const blob = await resolveMediaVariantBlob(row, v)
          if (blob) rowSources.set(v, blob)
        }
        const allowedSet = new Set([row.hash])
        assertScope()
        activeSection = "messageMedia"
        const prepared = await prepareMessageMediaBackup([row], undefined, allowedSet, rowSources)
        await db.transaction("rw", [db.messageMedia], async () => {
          for (const media of prepared) await putMessageMedia(media, db)
        })
        if (row.blobHash && !persistedMediaVariants.has(row.blobHash)) {
          persistedMediaVariants.set(row.blobHash, { rowHash: row.hash, field: "blob" })
        }
        if (row.thumbHash && !persistedMediaVariants.has(row.thumbHash)) {
          persistedMediaVariants.set(row.thumbHash, { rowHash: row.hash, field: "thumbBlob" })
        }
        if (row.originalHash && !persistedMediaVariants.has(row.originalHash)) {
          persistedMediaVariants.set(row.originalHash, { rowHash: row.hash, field: "originalBlob" })
        }
      }
      pendingMediaRows.length = 0
      pendingMediaRows.push(...remaining)
      // Release blobs no longer referenced by any remaining pending media row;
      // future rows reusing the same hash will read them back via `persistedMediaVariants`.
      const stillNeeded = new Set<string>()
      for (const row of pendingMediaRows) {
        if (row.blobHash) stillNeeded.add(row.blobHash)
        if (row.thumbHash) stillNeeded.add(row.thumbHash)
        if (row.originalHash) stillNeeded.add(row.originalHash)
      }
      for (const hash of [...completedMediaBlobs.keys()]) {
        if (!stillNeeded.has(hash)) {
          completedMediaBlobs.delete(hash)
          completedMediaHashes.delete(hash)
        }
      }
    }

    // The pet's appearance files (ADR-0058): each descriptor's bytes follow
    // it, so an asset is written as soon as the next record is anything else.
    // Their model rows are in the deferred bundle, so the orphan prune and the
    // missing-asset report wait for it.
    const pendingPetAssets: unknown[] = []
    let petAssetCollector = newPetAssetSourceCollector()
    const petAppearance = emptyPetAppearanceRestore()
    let petAssetsPort: PetAssetsBackupPort | null | undefined
    const petPort = async () => {
      if (petAssetsPort === undefined) petAssetsPort = await loadPetAssetsBackupPort()
      return petAssetsPort
    }
    const flushPetAssets = async () => {
      const rows = pendingPetAssets.splice(0)
      const sources = petAssetCollector.finish()
      petAssetCollector = newPetAssetSourceCollector()
      const port = await petPort()
      if (!port || rows.length === 0) return
      assertScope()
      activeSection = "petAssets"
      await restorePetAssetBatch({
        port,
        rows,
        sources,
        mergeStrategy: opts.mergeStrategy,
        summary,
        state: petAppearance,
      })
      extras.onSectionProgress?.({ section: "petAssets", processedRows: rows.length })
    }

    const relations = createRestoreRelations()
    const canvasComments: unknown[] = []
    let contextCommentsSeen = false
    const rowBufferBySection = new Map<string, unknown[]>()
    const flushStandaloneChunk = async (section: string, rows: unknown[]) => {
      if (rows.length === 0) return
      assertScope()
      activeSection = section
      const part = await applyBackupSectionSlice(
        db,
        shell({ [section]: rows } as BackupPayloadV3),
        opts,
        { ...extras, expectedScope: dbScope, storage: null, projectMcp: async () => [] },
        // Forward both session and authored ID maps plus skipped tombstoned sessions.
        { copies, sessionMapping, authoredMaps, skippedSessionIds, relations }
      )
      mergeImportSummary(summary, part.summary)
      extras.onSectionProgress?.({ section, processedRows: rows.length })
    }

    try {
      let observedChunks = 0
      const checkSessionTombstones = opts.mergeStrategy === "skip" && !opts.restoreDeleted

      for await (const event of readBackupStream(sourceFactory(), {
        passphrase,
        onChainState: (state) => {
          if (!expectedIdentity) return
          if (state.kind === "header") {
            if (state.chainHash !== expectedIdentity.headerHash) {
              throw new Error("Backup stream content changed during apply")
            }
          } else if (state.kind === "chunk") {
            const expected = expectedIdentity.chunkChainHashes[observedChunks]
            observedChunks += 1
            if (expected !== state.chainHash) {
              throw new Error("Backup stream content changed during apply")
            }
          } else if (state.kind === "footer") {
            if (
              state.chainHash !== expectedIdentity.chainHash ||
              observedChunks !== expectedIdentity.chunkChainHashes.length
            ) {
              throw new Error("Backup stream content changed during apply")
            }
          }
        },
      })) {
        if (event.kind === "header") {
          if (expectedIdentity && event.manifest.traceId !== expectedIdentity.traceId) {
            throw new Error("Backup stream content changed during apply")
          }
          manifest = makeStreamManifest(event.manifest)
          continue
        }
        if (event.kind !== "chunk") continue
        const { section, rows } = event
        if (!Object.hasOwn(SHAPES, section)) {
          throw new TypeError(`Unsupported backup section: ${section}`)
        }
        if (rows.length === 0) continue

        if (section !== "petAssetChunks" && pendingPetAssets.length > 0) await flushPetAssets()
        if (section === "petAssets") {
          pendingPetAssets.push(...rows)
          continue
        }
        if (section === "petAssetChunks") {
          for (const chunk of rows as SessionAssetSourceChunk[]) petAssetCollector.append(chunk)
          continue
        }
        if (section === "petModels" || section === "petCharacterBindings") {
          petAppearance.carried = true
        }

        if (AUTHORED_SECTION_SET.has(section)) {
          const bucket = (authoredBuf[section] ??= [])
          bucket.push(...rows)
          continue
        }
        await flushAuthoredIfReady()

        if (section === "sessions") {
          if (!opts.includeSessions) continue
          sessionsSeen = true
          importedAnySessionsOrMessages = true
          assertScope()
          activeSection = "sessions"
          const sessions = remapToCopies(
            "sessions",
            remapAuthoredReferences(rows, authoredMaps) as ChatSession[],
            copies
          )
          // `syncFieldClocks`: a "skip" restore preserves tombstones for
          // sessions deleted on this device, matching the package importer.
          const batchSummary = emptySummary()
          await db.transaction("rw", [db.sessions, db.syncFieldClocks], async () => {
            for (let i = 0; i < sessions.length; i += IMPORT_BATCH_SIZE) {
              const batch = sessions.slice(i, i + IMPORT_BATCH_SIZE)
              const existingRows = await db.sessions.bulkGet(batch.map((s) => s.id))
              const clockRows = checkSessionTombstones
                ? await db.syncFieldClocks.bulkGet(
                    batch.map((s) => ["sessions", s.id] as [string, string])
                  )
                : undefined
              const prepared: ChatSession[] = []
              for (let idx = 0; idx < batch.length; idx += 1) {
                const session = batch[idx]!
                const existing = existingRows[idx]
                if (!existing && clockRows?.[idx]?.tombstone !== undefined) {
                  // Tombstoned parent session will be skipped: do NOT map it so
                  // child messages, state, assets, and goals skip cleanly.
                  skippedSessionIds.add(session.id)
                  prepared.push(session)
                  continue
                }
                exportedSessionIds.add(session.id)
                const id =
                  copies.copyOf("sessions", session.id) ??
                  (existing && duplicating ? newRowId("s") : session.id)
                sessionMapping.set(session.id, id)
                restoredSessionIds.add(id)
                const row: ChatSession = { ...session, id }
                if (
                  row.programmaticCreator === undefined &&
                  existing?.programmaticCreator !== undefined
                ) {
                  row.programmaticCreator = existing.programmaticCreator
                }
                prepared.push(row)
              }
              await applyCollection<ChatSession>({
                rows: prepared,
                table: db.sessions,
                kind: "sessions",
                opts,
                summary: batchSummary,
                idPrefix: "s",
                respectBuiltIn: false,
                syncFieldClocks: db.syncFieldClocks,
              })
            }
          })
          mergeImportSummary(summary, batchSummary)
          extras.onSectionProgress?.({ section, processedRows: sessions.length })
          continue
        }

        if (section === "messages") {
          if (!opts.includeSessions) continue
          importedAnySessionsOrMessages = true
          assertScope()
          activeSection = "messages"
          const msgs = remapToCopies("messages", rows as StoredMessage[], copies)
          for (const message of msgs) {
            if (skippedSessionIds.has(message.sessionId)) continue
            for (const hash of collectMessageMediaHashes(message.parts)) {
              allowedMediaHashes.add(hash)
            }
          }
          // `applyMessagesBatch` reads `syncFieldClocks` for tombstones under "skip"
          // and remaps projectId and branch/quote IDs.
          const batchSummary = emptySummary()
          await db.transaction("rw", [db.messages, db.messageMediaRefs, db.syncFieldClocks], () =>
            applyMessagesBatch({
              rows: msgs,
              db,
              sessionMapping,
              opts,
              summary: batchSummary,
              skippedSessionIds,
              projectIdMap: authoredMaps.projects,
              messageIdMap,
              deferredMessagePatches,
            })
          )
          mergeImportSummary(summary, batchSummary)
          extras.onSectionProgress?.({ section, processedRows: msgs.length })
          continue
        }

        if (section === "sessionState") {
          if (!opts.includeSessions) continue
          assertScope()
          activeSection = "sessionState"
          const batchSummary = emptySummary()
          const states: SessionStateRow[] = []
          for (const state of rows as SessionStateRow[]) {
            if (skippedSessionIds.has(state.sessionId)) {
              batchSummary.skipped.sessionState = (batchSummary.skipped.sessionState ?? 0) + 1
              continue
            }
            states.push({
              ...state,
              sessionId: sessionMapping.get(state.sessionId) ?? state.sessionId,
            })
          }
          if (states.length > 0) {
            await db.transaction("rw", [db.sessionState, db.syncTombstones], () =>
              applyKeyedCollection<SessionStateRow>({
                rows: states,
                table: db.sessionState,
                kind: "sessionState",
                opts,
                summary: batchSummary,
                keyOf: (r) => r.sessionId,
              })
            )
          }
          mergeImportSummary(summary, batchSummary)
          extras.onSectionProgress?.({ section, processedRows: rows.length })
          continue
        }

        if (section === "conversationOverrides") {
          if (!opts.includeSessions) continue
          assertScope()
          activeSection = "conversationOverrides"
          const batchSummary = emptySummary()
          await db.transaction(
            "rw",
            [db.conversationOverrides, db.sessions, db.syncTombstones],
            () =>
              restoreConversationSettings(db, rows as ConversationOverrideRow[], opts, batchSummary)
          )
          mergeImportSummary(summary, batchSummary)
          extras.onSectionProgress?.({ section, processedRows: rows.length })
          continue
        }

        if (section === "sessionAssets") {
          if (!opts.includeSessions) continue
          if (activeAssetHash) await flushReadySessionAssets(false)
          for (const row of rows as SessionAsset[]) {
            if (!skippedSessionIds.has(row.sessionId)) pendingSessionAssets.push(row)
          }
          // Immediately commit metadata-only, 0-byte, or deduplicated shared assets.
          await flushReadySessionAssets(false)
          continue
        }

        if (section === "sessionAssetSourceChunks") {
          if (!opts.includeSessions) continue
          for (const chunk of rows as SessionAssetSourceChunk[]) {
            if (activeAssetHash && activeAssetHash !== chunk.contentHash) {
              await flushReadySessionAssets(false)
            }
            if (!activeAssetCollector) {
              activeAssetHash = chunk.contentHash
              activeAssetCollector = new BackupSourceCollector()
            }
            activeAssetCollector.append(chunk)
          }
          continue
        }

        if (section === "messageMedia") {
          if (currentMediaVariantHash) {
            finalizeCurrentMediaVariant()
            await flushReadyMediaRows(false)
          }
          for (const row of rows as MessageMediaBackupRow[]) pendingMediaRows.push(row)
          // Immediately flush rows whose variants are all 0-byte or already persisted.
          await flushReadyMediaRows(false)
          continue
        }

        if (section === "messageMediaChunks") {
          for (const chunk of rows as SessionAssetSourceChunk[]) {
            if (currentMediaVariantHash && currentMediaVariantHash !== chunk.contentHash) {
              finalizeCurrentMediaVariant()
              await flushReadyMediaRows(false)
            }
            currentMediaVariantHash = chunk.contentHash
            activeMediaCollector.append(chunk)
          }
          continue
        }

        // The same canvas comments under both names: `contextComments` holds
        // them all, so the older section only counts in a file without it.
        if (section === "canvasComments") {
          if (!contextCommentsSeen) canvasComments.push(...rows)
          continue
        }
        if (section === "contextComments") {
          contextCommentsSeen = true
          canvasComments.length = 0
        }

        if (section === "providerProfileStore") {
          profiles ??= {
            schemaVersion: 0,
            profileVersion: 0,
            providerProfiles: [],
            deploymentProfiles: [],
            transportProfiles: [],
            legacyAliases: {},
          }
          for (const row of rows) {
            const entry = row as { document: string; value: unknown }
            if (entry.document === "manifest") {
              const val = entry.value as { schemaVersion: number; profileVersion: number }
              profiles.schemaVersion = val.schemaVersion
              profiles.profileVersion = val.profileVersion
            } else {
              const field = {
                providerProfile: "providerProfiles",
                deploymentProfile: "deploymentProfiles",
                transportProfile: "transportProfiles",
              }[entry.document]
              if (field) (profiles[field as "providerProfiles"] as unknown[]).push(entry.value)
            }
          }
          continue
        }

        if (section === "localStorageSnapshots") {
          hasSnapshots = true
          for (const row of rows) {
            const entry = row as { key: string; snapshot: unknown }
            snapshots[entry.key] = entry.snapshot
          }
          continue
        }

        if (section === "settings") {
          if ((rows[0] as BackupPayloadV3["settings"])?.petSettings) petAppearance.carried = true
          assertScope()
          activeSection = "settings"
          const part = await applyBackupSectionSlice(
            db,
            shell({ settings: rows[0] as BackupPayloadV3["settings"] }),
            opts,
            { ...extras, expectedScope: dbScope, storage: null, projectMcp: async () => [] }
          )
          mergeImportSummary(summary, part.summary)
          continue
        }

        if (BUNDLED_RELATIONAL_SECTIONS.has(section)) {
          if (section === "libraryItems") {
            hadLibraryItemsOrAssets = true
            for (const item of rows as Array<{ mediaHash?: string }>) {
              if (item?.mediaHash) libraryMediaHashes.add(item.mediaHash)
            }
          }
          if (section === "libraryAssets") {
            hadLibraryItemsOrAssets = true
            for (const asset of rows as SessionAsset[]) {
              if (asset?.contentHash) libraryMediaHashes.add(`original:${asset.contentHash}`)
            }
          }
          if (section === "twinSources") {
            hadTwinSources = true
            for (const src of rows as TwinSource[]) {
              if (src?.original && isTwinSourceOriginalKey(src.original)) {
                twinOriginalHashes.add(src.original.mediaKey)
              }
            }
          }
          if (section === "petState") {
            deferredBundles[section] = rows[0]
          } else {
            const bucket = (deferredBundles[section] ??= []) as unknown[]
            bucket.push(...rows)
          }
          continue
        }

        // High-volume & standalone sections: batch up to IMPORT_BATCH_SIZE and flush immediately,
        // EXCEPT session-dependent tables arriving before `sessions` in legacy v4 files.
        // Parent tails can be smaller than one batch while their children stream
        // immediately. Apply those tails before resolving any child IDs.
        for (const dependency of SECTION_DEPENDENCIES.get(section) ?? []) {
          const tail = rowBufferBySection.get(dependency)
          if (tail) {
            rowBufferBySection.delete(dependency)
            await flushStandaloneChunk(dependency, tail)
          }
        }
        const pending = rowBufferBySection.get(section) ?? []
        pending.push(...rows)
        const mustWaitForSessions =
          opts.includeSessions && !sessionsSeen && SESSION_DEPENDENT_SECTIONS.has(section)
        if (!mustWaitForSessions && pending.length >= IMPORT_BATCH_SIZE) {
          rowBufferBySection.delete(section)
          await flushStandaloneChunk(section, pending)
        } else {
          rowBufferBySection.set(section, pending)
        }
      }

      await flushAuthoredIfReady()

      // Remap `projects.sessionIds` on projects written before `sessions` streamed,
      // and finalize duplicated session/message branch & parent references.
      if (opts.includeSessions && (restoredSessionIds.size > 0 || authoredMaps.projects?.size)) {
        assertScope()
        activeSection = "sessions"
        const hasRemappedSession = [...sessionMapping.entries()].some(([from, to]) => from !== to)
        if (
          authoredMaps.projects &&
          authoredMaps.projects.size > 0 &&
          (hasRemappedSession || skippedSessionIds.size > 0)
        ) {
          const targetProjectIds = [...new Set(authoredMaps.projects.values())]
          await db.transaction("rw", [db.projects], async () => {
            const projectRows = await db.projects.bulkGet(targetProjectIds)
            const updates = []
            for (const project of projectRows) {
              if (
                !project ||
                !Array.isArray(project.sessionIds) ||
                project.sessionIds.length === 0
              ) {
                continue
              }
              let changed = false
              const nextSessionIds: string[] = []
              for (const sid of project.sessionIds) {
                if (skippedSessionIds.has(sid)) {
                  changed = true
                  continue
                }
                const mapped = sessionMapping.get(sid)
                if (mapped && mapped !== sid) {
                  nextSessionIds.push(mapped)
                  changed = true
                } else {
                  nextSessionIds.push(sid)
                }
              }
              if (changed) {
                updates.push({ ...project, sessionIds: [...new Set(nextSessionIds)] })
              }
            }
            if (updates.length > 0) await db.projects.bulkPut(updates)
          })
        }

        if (restoredSessionIds.size > 0 && (messageIdMap.size > 0 || hasRemappedSession)) {
          await db.transaction("rw", [db.sessions, db.messages], () =>
            finalizeRestoredMessageAndSessionRefs({
              db,
              restoredSessionIds,
              sessionMapping,
              messageIdMap,
              deferredMessagePatches,
            })
          )
        }
      }

      await flushReadySessionAssets(true)
      await flushReadyMediaRows(true)
      if (pendingPetAssets.length > 0) await flushPetAssets()

      await flushStandaloneChunk("canvasComments", canvasComments)
      for (const [section, pending] of rowBufferBySection) {
        await flushStandaloneChunk(section, pending)
      }
      rowBufferBySection.clear()

      if (profiles) {
        for (const deployment of profiles.deploymentProfiles) {
          if (deployment.legacyProviderId) {
            profiles.legacyAliases[deployment.legacyProviderId] = deployment.id
          }
        }
        deferredBundles.providerProfileStore = profiles
      }
      if (hasSnapshots) deferredBundles.localStorageSnapshots = snapshots

      if (Object.keys(deferredBundles).length > 0) {
        assertScope()
        activeSection = "deferredBundles"
        const part = await applyBackupSectionSlice(
          db,
          shell(deferredBundles as BackupPayloadV3),
          opts,
          {
            ...extras,
            expectedScope: dbScope,
            projectMcp: async () => [],
          },
          // Files items and relational bundles receive both session and authored maps.
          { copies, sessionMapping, authoredMaps, skippedSessionIds }
        )
        mergeImportSummary(summary, part.summary)
      }

      if (petAppearance.carried) {
        const port = await petPort()
        if (port) {
          assertScope()
          activeSection = "petAssets"
          await finishPetAppearanceRestore({ port, summary, state: petAppearance })
        }
      }

      if (hadLibraryItemsOrAssets) {
        assertScope()
        activeSection = "libraryItems"
        await db.transaction("rw", [db.libraryItems, db.messageMediaRefs, db.messageMedia], () =>
          reconcileLibraryPins(db)
        )
      }
      if (hadTwinSources) {
        assertScope()
        activeSection = "twinSources"
        await db.transaction(
          "rw",
          [db.twinSources, db.messageMediaRefs, db.messageMedia],
          async () => {
            const released = await reconcileTwinSourceOriginals(db)
            await collectReleasedTwinSourceOriginals(released, db)
          }
        )
      }

      assertScope()
      activeSection = "mcpServers"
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

      invalidateStorageStatsCache()
      await invalidateBuiltInSeedState(db).catch(() => undefined)
      if (importedAnySessionsOrMessages) invalidateResidentCorpus()

      return summary
    } catch (err) {
      if (importedAnySessionsOrMessages) invalidateResidentCorpus()
      throw asPartialRestore(err, summary, activeSection)
    }
  })
}

export async function readStreamPackage(
  source: AsyncIterable<Uint8Array>,
  passphrase?: string
): Promise<ReadStreamPackageResult> {
  const payload: Record<string, unknown> = Object.create(null)
  const attachmentSources = new BackupSourceCollector()
  const previewSources = new BackupSourceCollector()
  const petAssetSources = newPetAssetSourceCollector()
  let pkg: BackupPackageV3 | undefined
  let profiles: ProfilesExport | undefined
  let profileManifestSeen = false
  for await (const event of readBackupStream(source, { passphrase })) {
    if (event.kind === "header") {
      pkg = {
        version: "3.0",
        manifest: {
          ...event.manifest,
          version: "3.0",
          schemaVersion: 3,
          // The v4 reader verifies the complete authenticated chain before returning this adapter.
          integrity: { algorithm: "SHA-256", checksum: "v4-authenticated-stream" },
        },
        payload,
      }
      continue
    }
    if (event.kind !== "chunk") continue
    const { section, rows } = event
    if (!Object.hasOwn(SHAPES, section))
      throw new TypeError(`Unsupported backup section: ${section}`)
    const shape = SHAPES[section as keyof BackupPayloadV3]
    if (shape === "binary") {
      const collector =
        section === "sessionAssetSourceChunks"
          ? attachmentSources
          : section === "petAssetChunks"
            ? petAssetSources
            : previewSources
      for (const row of rows) collector.append(row as SessionAssetSourceChunk)
    } else if (shape === "singleton") {
      if (rows.length > 1 || (rows.length && Object.hasOwn(payload, section)))
        throw new TypeError(`Duplicate singleton backup section: ${section}`)
      if (rows.length) payload[section] = rows[0]
    } else if (shape === "profiles") {
      profiles ??= {
        schemaVersion: 0,
        profileVersion: 0,
        providerProfiles: [],
        deploymentProfiles: [],
        transportProfiles: [],
        legacyAliases: {},
      }
      for (const row of rows) {
        const entry = row as { document: string; value: unknown }
        if (!entry || typeof entry !== "object")
          throw new TypeError("Invalid profile backup document")
        if (entry.document === "manifest") {
          if (profileManifestSeen || !entry.value || typeof entry.value !== "object")
            throw new TypeError("Invalid profile backup manifest")
          profileManifestSeen = true
          const value = entry.value as { schemaVersion: number; profileVersion: number }
          profiles.schemaVersion = value.schemaVersion
          profiles.profileVersion = value.profileVersion
        } else {
          const field = {
            providerProfile: "providerProfiles",
            deploymentProfile: "deploymentProfiles",
            transportProfile: "transportProfiles",
          }[entry.document]
          if (!field) throw new TypeError("Unsupported profile backup document")
          ;(profiles[field as "providerProfiles"] as unknown[]).push(entry.value)
        }
      }
      payload[section] = profiles
    } else if (shape === "snapshots") {
      const snapshots = (payload[section] ??= Object.create(null)) as Record<string, unknown>
      for (const row of rows) {
        const entry = row as { key: string; snapshot: unknown }
        if (!entry || typeof entry.key !== "string" || Object.hasOwn(snapshots, entry.key))
          throw new TypeError("Invalid or duplicate local storage snapshot")
        snapshots[entry.key] = entry.snapshot
      }
    } else {
      const target = (payload[section] ??= []) as unknown[]
      for (const row of rows) target.push(row)
    }
  }
  if (profiles) {
    for (const deployment of profiles.deploymentProfiles)
      if (deployment.legacyProviderId)
        profiles.legacyAliases[deployment.legacyProviderId] = deployment.id
  }
  if (!pkg || (profiles && !profileManifestSeen)) throw new TypeError("Backup stream is incomplete")
  return {
    pkg,
    extras: {
      attachmentSources: attachmentSources.finish(),
      previewSources: previewSources.finish(),
      petAssetSources: petAssetSources.finish(),
    },
  }
}
