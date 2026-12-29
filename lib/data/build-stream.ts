import { personalMessageForCopy } from "@/lib/execution/personal-marks"
import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import {
  exportAuthoredContent,
  portableSessionReferences,
  type AuthoredIdMaps,
} from "./authored-content"
import { ExportedConversations } from "./conversation-settings-backup"
import { PROFILE_STORE_SCHEMA_VERSION } from "@cognia/provider-types"
import { isPortableVideoJob } from "@/lib/db/media-generation-jobs"
import { COGSET_STATE_ID } from "@cognia/plugin-contract/types/plugin/plugin-cogset"
import { portableCogset, portableCogsetState } from "./apply-cogsets"
import { canvasCommentRowFromContext } from "@/lib/db/context-comments"
import { isSessionExposed } from "@/lib/chat/session-exposure"
import { collectMessageMediaHashes } from "@/lib/db/message-media-refs"
import { withPluginStorage } from "@/lib/db/plugin-storage"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { getDeviceMetadata } from "@/lib/device/device-identity"
import { redactMcpServerForExport } from "@/lib/mcp/credentials"
import { deepStripSecrets, settingsForBackup } from "@/lib/settings/profile-transfer"
import type { AppSettings } from "@cognia/agent-config-types"
import { isTauri } from "@/lib/tauri"
import { artifactsSnapshot } from "./snapshots/artifacts"
import { readAllSnapshots } from "./snapshots/helpers"
import { browserSnapshotStorage, SNAPSHOT_MODULES } from "./snapshots/registry"
import type { SnapshotEnv, SnapshotStorage } from "./snapshots/types"
import { createPagedTablePageIterator, type PagedReadable } from "./paged-table-reader"
import {
  createBackupStream,
  type BackupStreamSection,
  type BackupStreamManifestV4,
} from "./stream-format"
import type { ExportOptions } from "./types"
import { exportPortableRetrievalKeys, type PortableExportStore } from "./retrieval-key-backup"

import {
  exportLibraryAssets,
  exportMessageMediaRecords,
  exportSessionAssetRecords,
  listOwnedMediaHashes,
  readSessionAssets,
} from "./session-assets-backup"
import {
  exportScope,
  holdSection,
  isCommentExported,
  isLibraryItemExported,
  releaseSection,
  withExportSnapshot,
  type ExportScope,
  type HeldSection,
} from "./export-snapshot"
import { exportWallpaperAssets } from "./wallpaper-assets-backup"
import { APP_VERSION } from "@/lib/app-version"
import { loadPort } from "@/lib/modules/ports"

type RowFilter<T> = (row: T) => boolean | Promise<boolean>

function newTraceId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID()
  }
  const rand = () => Math.random().toString(16).slice(2, 10)
  return `${rand()}-${rand().slice(0, 4)}-${rand().slice(0, 4)}-${rand().slice(0, 4)}-${rand()}${rand().slice(0, 4)}`
}

export interface BuildBackupStreamExtras {
  pageSize?: number
  maxChunkBytes?: number
  encryption?: { passphrase: string }
  storage?: SnapshotStorage | null
  warn?: SnapshotEnv["warn"]
  profileDekStore?: PortableExportStore
}

/**
 * Build an additive v4 byte stream. Unlike `buildBackupPackage`, this API does
 * not create a `BackupPayloadV3`; each page is released after the consumer
 * pulls the corresponding encoded record.
 */
export async function* buildBackupStream(
  options: ExportOptions,
  extras: BuildBackupStreamExtras = {}
): AsyncIterable<Uint8Array> {
  const db = getDb()
  const device = (await getDeviceMetadata()) ?? undefined
  const manifest: BackupStreamManifestV4 = {
    traceId: newTraceId(),
    exportedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    backend: isTauri() ? "tauri-dexie" : "web-dexie",
    sourceSchemaVersion: db.verno,
    ...(device ? { device } : {}),
  }
  yield* createBackupStream({
    manifest,
    sections: buildBackupSections(options, extras),
    encryption: extras.encryption,
    maxChunkBytes: extras.maxChunkBytes,
  })
}

/** Records with bytes: read and encoded from the live database once the writer asks for them. */
interface LaterSections {
  later: (live: CogniaDB) => AsyncIterable<BackupStreamSection>
}

/**
 * Public page seam used by future file, WebDAV, and restore adapters.
 *
 * The consumer sets the pace here, and a file or network writer is far slower
 * than IndexedDB keeps a transaction open. So every row is read first, at one
 * moment, and held outside the heap until it is asked for.
 */
export async function* buildBackupSections(
  options: ExportOptions,
  extras: BuildBackupStreamExtras = {}
): AsyncIterable<BackupStreamSection> {
  const scope = exportScope(options)
  const live = getDb()
  const held = await withExportSnapshot(live, scope, async (snapshot, settings) => {
    const steps: (HeldSection | LaterSections)[] = []
    for await (const step of readSections(snapshot, settings, scope, options, extras)) {
      steps.push("later" in step ? step : holdSection(step))
    }
    return steps
  })
  held.reverse()
  for (let step = held.pop(); step; step = held.pop()) {
    if ("later" in step) yield* step.later(live)
    else yield await releaseSection(step)
  }
}

/** Runs inside the snapshot: awaits nothing but `db` and plain computation. */
async function* readSections(
  db: CogniaDB,
  settingsRow: AppSettings | undefined,
  scope: ExportScope,
  options: ExportOptions,
  extras: BuildBackupStreamExtras
): AsyncIterable<BackupStreamSection | LaterSections> {
  const iterate = createPagedTablePageIterator({ pageSize: extras.pageSize ?? 500, concurrency: 1 })
  const includeBuiltIns = scope.builtIns
  const includeCoreData = scope.coreData
  const includeMemories = scope.memories

  // Base64 source chunks sized so one fits a stream record of `maxChunkBytes`.
  const sourceChunkBytes = extras.maxChunkBytes
    ? Math.max(1, Math.floor(((extras.maxChunkBytes - 256) * 3) / 4))
    : undefined

  const authoredMembership: AuthoredIdMaps = {}
  yield* exportAuthoredContent(db, options, {
    membership: authoredMembership,
    pageSize: extras.pageSize,
  })

  if (settingsRow) {
    const settings = settingsForBackup(settingsRow, options.includeApiKey)
    yield { section: "settings", rows: [settings] }
    yield {
      later: async function* () {
        const wallpaperAssets = await exportWallpaperAssets(settingsRow.wallpapers)
        if (wallpaperAssets.length > 0) yield { section: "wallpaperAssets", rows: wallpaperAssets }
      },
    }
  }

  if (includeCoreData) {
    yield* tableSections("characters", db.characters, iterate, (row) =>
      includeBuiltIns ? true : !row.isBuiltIn
    )
    const portableSkillIds = new Set<string>()
    yield* tableSections("skills", db.skills, iterate, (row) => {
      if (!includeBuiltIns && row.isBuiltIn) return false
      portableSkillIds.add(row.id)
      return true
    })
    yield* tableSections("skillResources", db.skillResources, iterate, (row) =>
      portableSkillIds.has(row.skillId)
    )
    yield* tableSections("teams", db.teams, iterate, (row) =>
      includeBuiltIns ? true : !row.isBuiltIn
    )
    yield* tableSections("promptPresets", db.promptPresets, iterate)
    let emittedMcp = false
    for await (const page of iterate(db.mcpServers)) {
      if (page.length === 0) continue
      emittedMcp = true
      const redacted = page.map(redactMcpServerForExport)
      yield { section: "mcpServers", rows: redacted.map((entry) => entry.server) }
      const manifests = redacted.flatMap((entry) =>
        entry.references.length > 0
          ? [{ serverId: entry.server.id, references: entry.references }]
          : []
      )
      if (manifests.length > 0) yield { section: "mcpCredentialManifest", rows: manifests }
    }
    if (!emittedMcp) yield { section: "mcpServers", rows: [] }
    yield* tableSections("workspaceApprovals", db.workspaceApprovals, iterate)
  }

  if (scope.artifacts) {
    yield* tableSections("artifacts", db.artifacts, iterate)
    yield* tableSections("artifactVersions", db.artifactVersions, iterate)
    yield* tableSections("artifactPublications", db.artifactPublications, iterate)
    yield* tableSections("artifactAppData", db.artifactAppData, iterate)
    yield* tableSections("artifactAppDataSnapshots", db.artifactAppDataSnapshots, iterate)
  }

  if (includeCoreData) {
    yield* tableSections("canvasDocuments", db.canvasDocuments, iterate)
    yield* tableSections("canvasVersions", db.canvasVersions, iterate)
    const emittedCanvasCommentIds = new Set<string>()
    let emittedCanvasComments = false
    for await (const page of iterate(db.contextComments)) {
      const rows = page
        .filter((row) => row.resourceKind === "canvas-document")
        .map((row) => {
          emittedCanvasCommentIds.add(row.id)
          return canvasCommentRowFromContext(row)
        })
      if (rows.length > 0) {
        emittedCanvasComments = true
        yield { section: "canvasComments", rows }
      }
    }
    for await (const page of iterate(db.canvasComments)) {
      const rows = page.filter((row) => !emittedCanvasCommentIds.has(row.id))
      if (rows.length > 0) {
        emittedCanvasComments = true
        yield { section: "canvasComments", rows }
      }
    }
    if (!emittedCanvasComments) yield { section: "canvasComments", rows: [] }
  }

  if (includeCoreData || scope.artifacts) {
    yield* tableSections("contextComments", db.contextComments, iterate, (row) =>
      isCommentExported(scope, row)
    )
  }

  if (includeCoreData) {
    yield* tableSections("canvasSessions", db.canvasSessions, iterate)
    yield* tableSections("a2uiApps", db.a2uiApps, iterate, (row) =>
      includeBuiltIns ? true : !row.isBuiltIn
    )
    yield* tableSections("a2uiTemplates", db.a2uiTemplates, iterate)
    yield* tableSections("a2uiEventHistory", db.a2uiEventHistory, iterate)
    yield* tableSections("twins", db.twins, iterate)
    yield* tableSections("twinSources", db.twinSources, iterate)
    yield* tableSections("twinChunks", db.twinChunks, iterate)
    yield* tableSections("twinProfile", db.twinProfile, iterate)
    yield* tableSections("twinDrafts", db.twinDrafts, iterate)
    yield* tableSections("twinJobs", db.twinJobs, iterate)
    yield* tableSections("chatTemplates", db.chatTemplates, iterate)
    yield* tableSections("documentTemplates", db.documentTemplates, iterate)
    yield* tableSections("promptOverrides", db.promptOverrides, iterate)
    yield* tableSections("promptOverrideRevisions", db.promptOverrideRevisions, iterate)
    yield* tableSections("petState", db.petState, iterate)
    yield* tableSections("petCharacterBindings", db.petCharacterBindings, iterate)
    yield* tableSections("petModels", db.petModels, iterate)
    // The pet's appearance files ride their own binary section (ADR-0058),
    // through the pet module's port; without one they stay behind.
    yield {
      later: async function* () {
        const petAssets = await loadPort("pet-assets-backup")
        if (petAssets) {
          yield* petAssets.exportRecords({ chunkBytes: sourceChunkBytes ?? 48 * 1024 })
        }
      },
    }
    yield* tableSections("scheduledTasks", db.scheduledTasks, iterate)
    yield* tableSections("templateDefinitions", db.templateDefinitions, iterate)
    yield* tableSections("templatePackages", db.templatePackages, iterate)
    yield* tableSections("templateInstances", db.templateInstances, iterate)
    yield* tableSections("browserRecordings", db.browserRecordings, iterate)
    // Files page (ADR-0200). Pinned and owned bytes follow in the media
    // section below, together with the transcripts' media.
    yield* tableSections("libraryItems", db.libraryItems, iterate, (row) =>
      isLibraryItemExported(scope, row)
    )
    yield* tableSections("libraryFolders", db.libraryFolders, iterate)
    yield* tableSections("libraryCollections", db.libraryCollections, iterate)
    const libraryAssets = await exportLibraryAssets(db)
    if (libraryAssets.length > 0) yield { section: "libraryAssets", rows: libraryAssets }
    yield* tableSections("botDefinitions", db.botDefinitions, iterate)
    yield* tableSections("botInstallations", db.botInstallations, iterate, undefined, (row) =>
      options.includeApiKey
        ? row
        : { ...row, config: deepStripSecrets(row.config) as Record<string, unknown> }
    )
    // Only export children of parents that are in this stream.
    const siteIds = new Set<string>()
    yield* tableSections("siteProjects", db.siteProjects, iterate, (row) => {
      siteIds.add(row.id)
      return true
    })
    yield* tableSections("siteVersions", db.siteVersions, iterate, (row) => siteIds.has(row.siteId))
    yield* tableSections("siteResources", db.siteResources, iterate, (row) =>
      siteIds.has(row.siteId)
    )
    const datasetIds = new Set<string>()
    yield* tableSections("evalDatasets", db.evalDatasets, iterate, (row) => {
      datasetIds.add(row.id)
      return true
    })
    yield* tableSections("evalCases", db.evalCases, iterate, (row) => datasetIds.has(row.datasetId))
    yield* tableSections("evalDatasetVersions", db.evalDatasetVersions, iterate, (row) =>
      datasetIds.has(row.datasetId)
    )
    yield* tableSections("workflowApps", db.workflowApps, iterate)
  }

  if (includeMemories) {
    yield* tableSections("memories", db.memories, iterate)
    yield* tableSections("memoryEvidence", db.memoryEvidence, iterate)
    yield* tableSections("memoryJobs", db.memoryJobs, iterate)
    yield* tableSections("memoryAuditEvents", db.memoryAuditEvents, iterate)
  }

  if (includeCoreData || options.includeSessions) {
    yield* tableSections("retrievalProfiles", db.retrievalProfiles, iterate)
    yield* tableSections(
      "retrievalEncryptedContent",
      db.retrievalEncryptedContent,
      iterate,
      (row) =>
        row.kind !== "lexical_segment" &&
        (row.entityType === "memory"
          ? includeMemories
          : row.entityType === "compaction_checkpoint"
            ? options.includeSessions
            : includeCoreData)
    )
    // Deletion records travel with the same per-entity gating as the content
    // they guard — without them a restore resurrects hard-deleted entities.
    yield* tableSections("retrievalTombstones", db.retrievalTombstones, iterate, (row) =>
      row.entityType === "memory"
        ? includeMemories
        : row.entityType === "compaction_checkpoint"
          ? options.includeSessions
          : includeCoreData
    )
    const passphrase = extras.encryption?.passphrase
    if (passphrase) {
      yield {
        later: async function* () {
          const envelopes = await exportPortableRetrievalKeys(passphrase, extras.profileDekStore)
          yield { section: "retrievalProfileDeks", rows: envelopes }
        },
      }
    }
  }

  const portableSessionIds = new Set<string>()
  const conversations = new ExportedConversations()
  const emittedMessageMediaHashes = new Set<string>()
  const portableSessionsById = new Map<
    string,
    Pick<import("@cognia/agent-config-types").ChatSession, "platformBinding">
  >()
  if (options.includeSessions) {
    yield* tableSections(
      "sessions",
      db.sessions,
      iterate,
      (row) => {
        if (!isSessionExposed(row, "standard-export")) return false
        portableSessionIds.add(row.id)
        conversations.add(row)
        if (row.platformBinding) {
          portableSessionsById.set(row.id, { platformBinding: row.platformBinding })
        }
        return true
      },
      (row) => portableSessionReferences(row, authoredMembership)
    )
    yield* tableSections(
      "messages",
      db.messages,
      iterate,
      (row) => portableSessionIds.has(row.sessionId),
      async (row) => {
        const projected = await personalMessageForCopy(
          db,
          row,
          portableSessionsById.get(row.sessionId)
        )
        for (const hash of collectMessageMediaHashes(projected.parts)) {
          emittedMessageMediaHashes.add(hash)
        }
        return projected
      }
    )
    yield* tableSections("sessionState", db.sessionState, iterate, (row) =>
      portableSessionIds.has(row.sessionId)
    )
    yield* tableSections(
      "conversationOverrides",
      db.conversationOverrides,
      iterate,
      (row) => conversations.has(row),
      (row) => conversations.portable(row)
    )
    const sessionAssets = await readSessionAssets(db, portableSessionIds)
    yield { later: (live) => exportSessionAssetRecords(live, sessionAssets, sourceChunkBytes) }
  }

  // Session-linked core tables follow `sessions` so streaming restores already
  // have the session ID mapping when these rows arrive.
  if (includeCoreData) {
    yield* tableSections("traceAnnotations", db.traceAnnotations, iterate)
    yield* tableSections("chatGoals", db.chatGoals, iterate)
    yield* tableSections("loops", db.loops, iterate)
    yield* tableSections("agentPlans", db.agentPlans, iterate)
  }

  // Video jobs (ADR-0205): settled ones, scoped like the video they point at.
  if (includeCoreData || options.includeSessions) {
    yield* tableSections("mediaGenerationJobs", db.mediaGenerationJobs, iterate, (row) =>
      isPortableVideoJob(row, { includeCoreData, exportedSessionIds: portableSessionIds })
    )
  }

  // Transcript media plus the bytes Files and Twin sources keep, in one pass so a hash
  // shared by both is emitted once (the reader requires contiguous chunks).
  const ownedMediaHashes = includeCoreData ? await listOwnedMediaHashes(db) : []
  const mediaHashes = [...emittedMessageMediaHashes, ...ownedMediaHashes]
  yield { later: (live) => exportMessageMediaRecords(live, mediaHashes, sourceChunkBytes) }

  if (scope.plugins) {
    const portablePluginIds = new Set<string>()
    let emittedPlugins = false
    for await (const page of iterate(db.plugins)) {
      const rows = page.filter((row) => includeBuiltIns || row.source !== "builtin")
      if (rows.length === 0) continue
      emittedPlugins = true
      for (const row of rows) portablePluginIds.add(row.id)
      yield { section: "plugins", rows: await withPluginStorage(db, rows) }
    }
    if (!emittedPlugins) yield { section: "plugins", rows: [] }
    yield* tableSections("pluginPermissions", db.pluginPermissions, iterate, (row) =>
      portablePluginIds.has(row.pluginId)
    )
    yield* tableSections("pluginReviews", db.pluginReviews, iterate, (row) =>
      portablePluginIds.has(row.pluginId)
    )
    yield* tableSections("pluginAnalytics", db.pluginAnalytics, iterate, (row) =>
      portablePluginIds.has(row.pluginId)
    )
    yield* tableSections("pluginInstallOrigins", db.pluginInstallOrigins, iterate, (row) =>
      portablePluginIds.has(row.pluginId)
    )
    // Cogsets name built-ins too, so they travel whole, minus this host's
    // last activation result (ADR-0209).
    let emittedCogsets = false
    for await (const page of iterate(db.pluginCogsets)) {
      if (page.length === 0) continue
      emittedCogsets = true
      yield { section: "pluginCogsets", rows: page.map(portableCogset) }
    }
    if (!emittedCogsets) yield { section: "pluginCogsets", rows: [] }
    yield {
      section: "pluginCogsetState",
      rows: portableCogsetState(await db.pluginCogsetState.get(COGSET_STATE_ID)),
    }
    yield* tableSections("cogpackInstalls", db.cogpackInstalls, iterate)
  }

  if (scope.settings) {
    const profileMeta = await db.profileStoreMeta.get("singleton")
    yield {
      section: "providerProfileStore",
      rows: [
        {
          document: "manifest",
          value: {
            schemaVersion: PROFILE_STORE_SCHEMA_VERSION,
            profileVersion: profileMeta?.profileVersion ?? 0,
          },
        },
      ],
    }
    yield* taggedTableSections("providerProfile", db.providerProfiles, iterate)
    yield* taggedTableSections("deploymentProfile", db.deploymentProfiles, iterate)
    yield* taggedTableSections("transportProfile", db.transportProfiles, iterate)
  }

  if (scope.localStorage) {
    const storage = extras.storage === undefined ? browserSnapshotStorage() : extras.storage
    if (storage) {
      const modules = scope.artifacts
        ? SNAPSHOT_MODULES
        : SNAPSHOT_MODULES.filter((module) => module.key !== artifactsSnapshot.key)
      const { snapshots } = readAllSnapshots(modules, { storage, warn: extras.warn })
      for (const [key, snapshot] of Object.entries(snapshots)) {
        yield { section: "localStorageSnapshots", rows: [{ key, snapshot }] }
      }
    }
  }
}

async function* taggedTableSections<T, TKey>(
  document: string,
  table: PagedReadable<T, TKey>,
  iterate: <TRow, TPrimaryKey>(source: PagedReadable<TRow, TPrimaryKey>) => AsyncIterable<TRow[]>
): AsyncIterable<BackupStreamSection> {
  for await (const page of iterate(table)) {
    if (page.length > 0) {
      yield {
        section: "providerProfileStore",
        rows: page.map((value) => ({ document, value })),
      }
    }
  }
}

async function* tableSections<T, TKey, TOut = T>(
  section: string,
  table: PagedReadable<T, TKey>,
  iterate: <TRow, TPrimaryKey>(source: PagedReadable<TRow, TPrimaryKey>) => AsyncIterable<TRow[]>,
  filter?: RowFilter<T>,
  transform?: (row: T) => TOut | Promise<TOut>
): AsyncIterable<BackupStreamSection> {
  let emitted = false
  for await (const page of iterate(table)) {
    const rows: unknown[] = []
    for (const row of page) {
      if (!filter || (await filter(row))) {
        const projected = transform ? await transform(row) : row
        rows.push(section === "messages" ? projectRemoteDocumentData(projected, true) : projected)
      }
    }
    if (rows.length > 0) {
      emitted = true
      yield { section, rows }
    }
  }
  if (!emitted) yield { section, rows: [] }
}
