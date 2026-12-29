// Reads the catalog-declared portable Dexie subset represented by the v3
// envelope and assembles a `BackupPackageV3`.
// Built-in rows (characters/skills/teams seeded by the app) are filtered by
// default — they'd just be re-seeded on import — but `includeBuiltIns: true`
// can override for "true full snapshot" use cases.

import { personalMessageForCopy } from "@/lib/execution/personal-marks"
import { projectRemoteDocumentData } from "@/lib/chat/attachments/remote-document"
import { backupOwner } from "./backup-owner"
import {
  exportAuthoredContent,
  portableSessionReferences,
  type AuthoredIdMaps,
} from "./authored-content"
import { ExportedConversations } from "./conversation-settings-backup"
import { withPluginStorage } from "@/lib/db/plugin-storage"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { isPortableVideoJob } from "@/lib/db/media-generation-jobs"
import { COGSET_STATE_ID } from "@cognia/plugin-contract/types/plugin/plugin-cogset"
import { PET_STATE_ID } from "@cognia/plugin-contract/types/pet/index"
import { portableCogset, portableCogsetState } from "./apply-cogsets"
import { getDeviceMetadata } from "@/lib/device/device-identity"
import { isTauri } from "@/lib/tauri"
import { canonicalStringify } from "./migrate"
import { sha256Hex } from "./crypto"
import {
  EXPORT_SCHEMA_VERSION,
  type BackupManifestV3,
  type BackupPackageV3,
  type BackupPayloadV3,
  type ExportOptions,
  type OpaqueBackupPackage,
} from "./types"
import { browserSnapshotStorage, SNAPSHOT_MODULES } from "./snapshots/registry"
import { artifactsSnapshot } from "./snapshots/artifacts"
import { readAllSnapshots } from "./snapshots/helpers"
import type { SnapshotEnv, SnapshotStorage } from "./snapshots/types"
import { collectMessageMediaHashes } from "@/lib/db/message-media-refs"
import { filterExposedSessions } from "@/lib/chat/session-exposure"
import { canvasCommentRowFromContext } from "@/lib/db/context-comments"
import { exportStoredProfilesRedacted } from "@/lib/db/provider-profiles"
import { deepStripSecrets, settingsForBackup } from "@/lib/settings/profile-transfer"
import { createPagedTableReader } from "./paged-table-reader"
import { redactMcpServerForExport } from "@/lib/mcp/credentials"

import {
  exportLibraryAssets,
  exportMessageMediaRecords,
  exportSessionAssetRecords,
  listOwnedMediaHashes,
  readSessionAssets,
} from "./session-assets-backup"
import type { SessionAsset } from "@/lib/db/session-assets"
import {
  exportScope,
  isCommentExported,
  isLibraryItemExported,
  withExportSnapshot,
  type ExportScope,
} from "./export-snapshot"
import type { AppSettings } from "@cognia/agent-config-types"
import { exportWallpaperAssets } from "./wallpaper-assets-backup"

const APP_VERSION = "0.1.0"

function newTraceId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID()
  }
  // Fallback: random hex chunk. Enough uniqueness for the user's own files.
  const rand = () => Math.random().toString(16).slice(2, 10)
  return `${rand()}-${rand().slice(0, 4)}-${rand().slice(0, 4)}-${rand().slice(0, 4)}-${rand()}${rand().slice(0, 4)}`
}

/** Optional knobs for tests / non-browser callers. */
export interface BuildBackupExtras {
  /** Override `localStorage` source. Defaults to `browserSnapshotStorage()`. */
  storage?: SnapshotStorage | null
  /** Forwarded to snapshot read warnings. */
  warn?: SnapshotEnv["warn"]
}

/**
 * Read every v3-portable table and assemble the payload. The payload is canonicalized
 * (keys sorted recursively) before its SHA-256 is computed so the manifest's
 * checksum field is stable across JS engines and table-iteration orders.
 */
export async function buildBackupPackage(
  opts: ExportOptions,
  extras: BuildBackupExtras = {}
): Promise<BackupPackageV3> {
  await assertLegacyBackupFits(opts)
  const scope = exportScope(opts)
  const live = getDb()
  const { payload, settingsRow, sessionAssets, mediaHashes } = await withExportSnapshot(
    live,
    scope,
    (snapshot, settings) => readPayload(snapshot, settings, scope, opts)
  )

  // Bytes and other storage, outside the snapshot.
  const wallpaperAssets = await exportWallpaperAssets(settingsRow?.wallpapers)
  if (wallpaperAssets.length > 0) payload.wallpaperAssets = wallpaperAssets
  for await (const record of exportSessionAssetRecords(live, sessionAssets)) {
    if (record.section === "sessionAssets") (payload.sessionAssets ??= []).push(...record.rows)
    else (payload.sessionAssetSourceChunks ??= []).push(...record.rows)
  }
  for await (const record of exportMessageMediaRecords(live, mediaHashes)) {
    if (record.section === "messageMedia") (payload.messageMedia ??= []).push(...record.rows)
    else (payload.messageMediaChunks ??= []).push(...record.rows)
  }

  // localStorage-backed Zustand persist faces (external agents, custom
  // modes, agent teams, custom themes, artifacts, canvas prefs, …). Each
  // module's `read` is non-throwing — a single corrupt persist key cannot
  // brick the build.
  const storage = !scope.localStorage
    ? null
    : extras.storage === undefined
      ? browserSnapshotStorage()
      : extras.storage
  if (storage) {
    const env: SnapshotEnv = { storage, warn: extras.warn }
    const snapshotModules = scope.artifacts
      ? SNAPSHOT_MODULES
      : SNAPSHOT_MODULES.filter((module) => module.key !== artifactsSnapshot.key)
    const { snapshots } = readAllSnapshots(snapshotModules, env)
    if (Object.keys(snapshots).length > 0) {
      payload.localStorageSnapshots = snapshots
    }
  }

  assertLegacyPayloadFits(payload)
  const checksum = await sha256Hex(canonicalStringify(payload))
  // Optional provenance — restore + history surface "which device wrote this".
  const device = (await getDeviceMetadata()) ?? undefined
  const manifest: BackupManifestV3 = {
    version: "3.0",
    schemaVersion: EXPORT_SCHEMA_VERSION,
    traceId: newTraceId(),
    exportedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    backend: isTauri() ? "tauri-dexie" : "web-dexie",
    integrity: { algorithm: "SHA-256", checksum },
    ...(device ? { device } : {}),
  }

  return { version: "3.0", manifest, payload }
}

/** Everything the package takes from the snapshot; the bytes it names are read as they are encoded. */
interface PayloadRead {
  payload: BackupPayloadV3
  settingsRow: AppSettings | undefined
  sessionAssets: SessionAsset[]
  mediaHashes: string[]
}

/** Runs inside the snapshot: awaits nothing but `db` and plain computation. */
async function readPayload(
  db: CogniaDB,
  settingsRow: AppSettings | undefined,
  scope: ExportScope,
  opts: ExportOptions
): Promise<PayloadRead> {
  const includeBuiltIns = scope.builtIns
  const includeSettings = scope.settings
  const includeCoreData = scope.coreData
  const includeMemories = scope.memories
  const includePlugins = scope.plugins
  const readTable = createPagedTableReader({ pageSize: 500, concurrency: 4 })

  const [
    characters,
    skills,
    skillResources,
    teams,
    promptPresets,
    mcpServers,
    sessions,
    messages,
    sessionState,
    conversationOverrides,
    workspaceApprovals,
    artifacts,
    artifactVersions,
    artifactPublications,
    artifactAppData,
    artifactAppDataSnapshots,
    canvasDocuments,
    canvasVersions,
    legacyCanvasComments,
    contextComments,
    canvasSessions,
    a2uiApps,
    a2uiTemplates,
    a2uiEventHistory,
    twins,
    twinSources,
    twinChunks,
    twinProfile,
    twinDrafts,
    twinJobs,
    memories,
    memoryEvidence,
    memoryJobs,
    memoryAuditEvents,
    retrievalProfiles,
    retrievalEncryptedContent,
    retrievalTombstones,
    plugins,
    pluginPermissions,
    pluginReviews,
    pluginAnalytics,
    pluginInstallOrigins,
    pluginCogsets,
    pluginCogsetState,
    cogpackInstalls,
    chatTemplates,
    documentTemplates,
    promptOverrides,
    promptOverrideRevisions,
    scheduledTasks,
    petState,
    petCharacterBindings,
    petModels,
    templateDefinitions,
    templatePackages,
    templateInstances,
    browserRecordings,
    providerProfileStore,
    libraryItems,
    libraryFolders,
    libraryCollections,
    libraryAssets,
    botDefinitions,
    botInstallations,
    siteProjects,
    siteVersions,
    siteResources,
    evalDatasets,
    evalCases,
    evalDatasetVersions,
    traceAnnotations,
    chatGoals,
    loops,
    agentPlans,
    workflowApps,
    ownedMediaHashes,
    mediaGenerationJobs,
  ] = await Promise.all([
    includeCoreData ? readTable(db.characters) : Promise.resolve([]),
    includeCoreData ? readTable(db.skills) : Promise.resolve([]),
    includeCoreData ? readTable(db.skillResources) : Promise.resolve([]),
    includeCoreData ? readTable(db.teams) : Promise.resolve([]),
    includeCoreData ? readTable(db.promptPresets) : Promise.resolve([]),
    includeCoreData ? readTable(db.mcpServers) : Promise.resolve([]),
    opts.includeSessions ? readTable(db.sessions) : Promise.resolve([]),
    opts.includeSessions ? readTable(db.messages) : Promise.resolve([]),
    opts.includeSessions ? readTable(db.sessionState) : Promise.resolve([]),
    opts.includeSessions ? readTable(db.conversationOverrides) : Promise.resolve([]),
    includeCoreData ? readTable(db.workspaceApprovals) : Promise.resolve([]),
    scope.artifacts ? readTable(db.artifacts) : Promise.resolve([]),
    scope.artifacts ? readTable(db.artifactVersions) : Promise.resolve([]),
    scope.artifacts ? readTable(db.artifactPublications) : Promise.resolve([]),
    scope.artifacts ? readTable(db.artifactAppData) : Promise.resolve([]),
    scope.artifacts ? readTable(db.artifactAppDataSnapshots) : Promise.resolve([]),
    includeCoreData ? readTable(db.canvasDocuments) : Promise.resolve([]),
    includeCoreData ? readTable(db.canvasVersions) : Promise.resolve([]),
    includeCoreData ? readTable(db.canvasComments) : Promise.resolve([]),
    includeCoreData || scope.artifacts ? readTable(db.contextComments) : Promise.resolve([]),
    includeCoreData ? readTable(db.canvasSessions) : Promise.resolve([]),
    includeCoreData ? readTable(db.a2uiApps) : Promise.resolve([]),
    includeCoreData ? readTable(db.a2uiTemplates) : Promise.resolve([]),
    includeCoreData ? readTable(db.a2uiEventHistory) : Promise.resolve([]),
    includeCoreData ? readTable(db.twins) : Promise.resolve([]),
    includeCoreData ? readTable(db.twinSources) : Promise.resolve([]),
    includeCoreData ? readTable(db.twinChunks) : Promise.resolve([]),
    includeCoreData ? readTable(db.twinProfile) : Promise.resolve([]),
    includeCoreData ? readTable(db.twinDrafts) : Promise.resolve([]),
    includeCoreData ? readTable(db.twinJobs) : Promise.resolve([]),
    includeMemories ? readTable(db.memories) : Promise.resolve([]),
    includeMemories ? readTable(db.memoryEvidence) : Promise.resolve([]),
    includeMemories ? readTable(db.memoryJobs) : Promise.resolve([]),
    includeMemories ? readTable(db.memoryAuditEvents) : Promise.resolve([]),
    includeCoreData || opts.includeSessions ? readTable(db.retrievalProfiles) : Promise.resolve([]),
    includeCoreData || opts.includeSessions
      ? readTable(db.retrievalEncryptedContent)
      : Promise.resolve([]),
    includeCoreData || opts.includeSessions
      ? readTable(db.retrievalTombstones)
      : Promise.resolve([]),
    includePlugins ? readTable(db.plugins) : Promise.resolve([]),
    includePlugins ? readTable(db.pluginPermissions) : Promise.resolve([]),
    includePlugins ? readTable(db.pluginReviews) : Promise.resolve([]),
    includePlugins ? readTable(db.pluginAnalytics) : Promise.resolve([]),
    includePlugins ? readTable(db.pluginInstallOrigins) : Promise.resolve([]),
    includePlugins ? readTable(db.pluginCogsets) : Promise.resolve([]),
    includePlugins ? db.pluginCogsetState.get(COGSET_STATE_ID) : Promise.resolve(undefined),
    includePlugins ? readTable(db.cogpackInstalls) : Promise.resolve([]),
    includeCoreData ? readTable(db.chatTemplates) : Promise.resolve([]),
    includeCoreData ? readTable(db.documentTemplates) : Promise.resolve([]),
    includeCoreData ? readTable(db.promptOverrides) : Promise.resolve([]),
    includeCoreData ? readTable(db.promptOverrideRevisions) : Promise.resolve([]),
    includeCoreData ? readTable(db.scheduledTasks) : Promise.resolve([]),
    includeCoreData ? db.petState.get(PET_STATE_ID) : Promise.resolve(undefined),
    includeCoreData ? readTable(db.petCharacterBindings) : Promise.resolve([]),
    includeCoreData ? readTable(db.petModels) : Promise.resolve([]),
    includeCoreData ? readTable(db.templateDefinitions) : Promise.resolve([]),
    includeCoreData ? readTable(db.templatePackages) : Promise.resolve([]),
    includeCoreData ? readTable(db.templateInstances) : Promise.resolve([]),
    includeCoreData ? readTable(db.browserRecordings) : Promise.resolve([]),
    includeSettings ? exportStoredProfilesRedacted() : Promise.resolve(undefined),
    includeCoreData ? readTable(db.libraryItems) : Promise.resolve([]),
    includeCoreData ? readTable(db.libraryFolders) : Promise.resolve([]),
    includeCoreData ? readTable(db.libraryCollections) : Promise.resolve([]),
    includeCoreData ? exportLibraryAssets(db) : Promise.resolve([]),
    includeCoreData ? readTable(db.botDefinitions) : Promise.resolve([]),
    includeCoreData ? readTable(db.botInstallations) : Promise.resolve([]),
    includeCoreData ? readTable(db.siteProjects) : Promise.resolve([]),
    includeCoreData ? readTable(db.siteVersions) : Promise.resolve([]),
    includeCoreData ? readTable(db.siteResources) : Promise.resolve([]),
    includeCoreData ? readTable(db.evalDatasets) : Promise.resolve([]),
    includeCoreData ? readTable(db.evalCases) : Promise.resolve([]),
    includeCoreData ? readTable(db.evalDatasetVersions) : Promise.resolve([]),
    includeCoreData ? readTable(db.traceAnnotations) : Promise.resolve([]),
    includeCoreData ? readTable(db.chatGoals) : Promise.resolve([]),
    includeCoreData ? readTable(db.loops) : Promise.resolve([]),
    includeCoreData ? readTable(db.agentPlans) : Promise.resolve([]),
    includeCoreData ? readTable(db.workflowApps) : Promise.resolve([]),
    includeCoreData ? listOwnedMediaHashes(db) : Promise.resolve([] as string[]),
    includeCoreData || opts.includeSessions
      ? readTable(db.mediaGenerationJobs)
      : Promise.resolve([]),
  ])

  const settings = settingsRow ? settingsForBackup(settingsRow, opts.includeApiKey) : undefined
  // The older table keeps what was never moved; a moved comment counts once.
  const movedCanvasComments = contextComments.filter(
    (row) => row.resourceKind === "canvas-document"
  )
  const movedCanvasCommentIds = new Set(movedCanvasComments.map((row) => row.id))
  const canvasComments = [
    ...movedCanvasComments.map(canvasCommentRowFromContext),
    ...legacyCanvasComments.filter((row) => !movedCanvasCommentIds.has(row.id)),
  ]

  const filteredCharacters = includeBuiltIns ? characters : characters.filter((c) => !c.isBuiltIn)
  const filteredSkills = includeBuiltIns ? skills : skills.filter((s) => !s.isBuiltIn)
  const filteredTeams = includeBuiltIns ? teams : teams.filter((t) => !t.isBuiltIn)
  // Resources of skipped built-in skills are also skipped, otherwise the
  // import would have orphan rows pointing at missing skills.
  const keptSkillIds = new Set(filteredSkills.map((s) => s.id))
  const filteredSkillResources = includeBuiltIns
    ? skillResources
    : skillResources.filter((r) => keptSkillIds.has(r.skillId))
  const filteredPlugins = await withPluginStorage(
    db,
    includeBuiltIns ? plugins : plugins.filter((plugin) => plugin.source !== "builtin")
  )
  const keptPluginIds = new Set(filteredPlugins.map((plugin) => plugin.id))
  const redactedMcp = mcpServers.map(redactMcpServerForExport)
  const portableRetrievalContent = retrievalEncryptedContent.filter(
    (row) =>
      row.kind !== "lexical_segment" &&
      (row.entityType === "memory"
        ? includeMemories
        : row.entityType === "compaction_checkpoint"
          ? opts.includeSessions
          : includeCoreData)
  )
  // Tombstones follow the same per-entity gating as the content they guard: a
  // memory tombstone belongs to the memory slice, a checkpoint tombstone to
  // the session slice. Dropping them here is what used to let a restore
  // resurrect hard-deleted rows.
  const portableRetrievalTombstones = retrievalTombstones.filter((row) =>
    row.entityType === "memory"
      ? includeMemories
      : row.entityType === "compaction_checkpoint"
        ? opts.includeSessions
        : includeCoreData
  )

  const payload: BackupPayloadV3 = {
    settings,
    characters: filteredCharacters,
    skills: filteredSkills,
    skillResources: filteredSkillResources,
    teams: filteredTeams,
    promptPresets,
    mcpServers: redactedMcp.map((entry) => entry.server),
    mcpCredentialManifest: redactedMcp
      .filter((entry) => entry.references.length > 0)
      .map((entry) => ({ serverId: entry.server.id, references: entry.references })),
    workspaceApprovals,
    artifacts,
    artifactVersions,
    // An Artifact App's publications, data and snapshots travel with its
    // source; its Install does not (ADR-0261 §8).
    artifactPublications,
    artifactAppData,
    artifactAppDataSnapshots,
    canvasDocuments,
    canvasVersions,
    canvasComments,
    contextComments: contextComments.filter((row) => isCommentExported(scope, row)),
    canvasSessions,
    // A2UI: built-in apps stay local; only user-created apps round-trip.
    a2uiApps: includeBuiltIns ? a2uiApps : a2uiApps.filter((a) => !a.isBuiltIn),
    a2uiTemplates,
    a2uiEventHistory,
    // Twin tables (schema v14): no built-in concept, so includeBuiltIns
    // is a no-op here. Profile is exported in full — the apply path will
    // overwrite by twinId so the import side never accumulates duplicates.
    twins,
    twinSources,
    twinChunks,
    twinProfile,
    twinDrafts,
    twinJobs,
    ...(includeMemories ? { memories, memoryEvidence, memoryJobs, memoryAuditEvents } : {}),
    // The tombstone slice is gated on ITS OWN emptiness too: an export with
    // memories but no encrypted projections (retrieval sync never ran) must
    // still carry its tombstones, or the restore resurrects deleted rows —
    // the bug this field exists to prevent.
    ...(includeCoreData ||
    portableRetrievalContent.length > 0 ||
    portableRetrievalTombstones.length > 0
      ? {
          retrievalProfiles,
          retrievalEncryptedContent: portableRetrievalContent,
          retrievalTombstones: portableRetrievalTombstones,
        }
      : {}),
    plugins: filteredPlugins,
    pluginPermissions: pluginPermissions.filter((row) => keptPluginIds.has(row.pluginId)),
    pluginReviews: pluginReviews.filter((row) => keptPluginIds.has(row.pluginId)),
    pluginAnalytics: pluginAnalytics.filter((row) => keptPluginIds.has(row.pluginId)),
    // An origin describes an exported plugin; a built-in's is derived from its
    // path, so it follows the plugin filter like the child rows above.
    pluginInstallOrigins: pluginInstallOrigins.filter((row) => keptPluginIds.has(row.pluginId)),
    // Cogsets name built-ins too, so they travel whole.
    pluginCogsets: pluginCogsets.map(portableCogset),
    pluginCogsetState: portableCogsetState(pluginCogsetState),
    cogpackInstalls,
    // No built-in concept, so `includeBuiltIns` is a no-op here: every row is
    // something the user typed.
    chatTemplates,
    // Same shape of thing as a chat template: every row is something the user
    // saved. The built-in document templates are code and never travel.
    documentTemplates,
    // Every binding is something the user published over a shipped template;
    // the shipped defaults themselves are code and never travel.
    promptOverrides,
    promptOverrideRevisions,
    // Configuration only. Run history stays on the machine that ran it.
    scheduledTasks,
    // The desktop pet (ADR-0273). `petState` is the one singleton row; model
    // FILES, Sprite atlases and Media Packs stay behind here (Blobs do not
    // survive JSON.stringify; only the stream backup carries them, ADR-0058),
    // so `petModels` travels as the metadata around them, carrying the user's
    // transform and motion tuning. `JSON.stringify` drops an undefined value,
    // so a machine with no pet set up ships nothing extra.
    petState,
    petCharacterBindings,
    petModels,
    templateDefinitions,
    templatePackages,
    templateInstances,
    browserRecordings,
    providerProfileStore,
    // Files page (ADR-0200). Gated with the rest of the core data below.
    libraryItems: libraryItems.filter((row) => isLibraryItemExported(scope, row)),
    libraryFolders,
    libraryCollections,
    libraryAssets,
    botDefinitions,
    botInstallations: opts.includeApiKey
      ? botInstallations
      : botInstallations.map((row) => ({
          ...row,
          config: deepStripSecrets(row.config) as Record<string, unknown>,
        })),
    siteProjects,
    siteVersions,
    siteResources,
    evalDatasets,
    evalCases,
    evalDatasetVersions,
    traceAnnotations,
    chatGoals,
    loops,
    agentPlans,
    workflowApps,
  }
  const authoredMembership: AuthoredIdMaps = {}
  for await (const section of exportAuthoredContent(db, opts, {
    sessions,
    membership: authoredMembership,
  })) {
    if (!Array.isArray(section.rows)) continue
    const rows = ((payload as Record<string, unknown>)[section.section] ??= []) as unknown[]
    rows.push(...section.rows)
  }
  const emittedMessageMediaHashes = new Set<string>()
  if (opts.includeSessions) {
    const exportedSessions = filterExposedSessions(sessions, "standard-export").map((row) =>
      portableSessionReferences(row, authoredMembership)
    )
    const exportedSessionById = new Map(exportedSessions.map((session) => [session.id, session]))
    const exportedSessionIds = new Set(exportedSessionById.keys())
    payload.sessions = exportedSessions
    const exportedMessages = []
    for (const message of messages) {
      if (!exportedSessionIds.has(message.sessionId)) continue
      const marked = await personalMessageForCopy(
        db,
        message,
        exportedSessionById.get(message.sessionId)
      )
      const projected = projectRemoteDocumentData(marked, true)
      for (const hash of collectMessageMediaHashes(projected.parts)) {
        emittedMessageMediaHashes.add(hash)
      }
      exportedMessages.push(projected)
    }
    payload.messages = exportedMessages
    payload.sessionState = sessionState.filter((state) => exportedSessionIds.has(state.sessionId))
    const conversations = new ExportedConversations()
    for (const session of exportedSessions) conversations.add(session)
    payload.conversationOverrides = conversationOverrides
      .filter((row) => conversations.has(row))
      .map((row) => conversations.portable(row))
  }
  // Images and sources: the exported transcripts' media, plus whatever the
  // Files page keeps or owns (its conversations may not be exported, or may no
  // longer exist). One pass so a shared hash is carried once.
  const exportedSessionIds = opts.includeSessions
    ? new Set((payload.sessions ?? []).map((session) => session.id))
    : new Set<string>()
  // Video jobs (ADR-0205): settled ones, scoped like the video they point at.
  const portableJobs = mediaGenerationJobs.filter((row) =>
    isPortableVideoJob(row, { includeCoreData, exportedSessionIds })
  )
  // Emitted whenever the domains that own jobs are exported (the payload
  // carries every portable section, even empty); absent otherwise.
  if (includeCoreData || opts.includeSessions) payload.mediaGenerationJobs = portableJobs
  if (!includeSettings) delete payload.settings
  if (!includeSettings) delete payload.providerProfileStore
  if (!includeCoreData) {
    for (const key of [
      "characters",
      "skills",
      "skillResources",
      "teams",
      "promptPresets",
      "mcpServers",
      "mcpCredentialManifest",
      "workspaceApprovals",
      "ttsProviderKeys",
      "canvasDocuments",
      "canvasVersions",
      "canvasComments",
      "canvasSessions",
      "a2uiApps",
      "a2uiTemplates",
      "a2uiEventHistory",
      "twins",
      "twinSources",
      "twinChunks",
      "twinProfile",
      "twinDrafts",
      "twinJobs",
      "memories",
      "memoryEvidence",
      "memoryJobs",
      "memoryAuditEvents",
      "retrievalProfileDeks",
      "chatTemplates",
      "documentTemplates",
      "promptOverrides",
      "promptOverrideRevisions",
      "scheduledTasks",
      "petState",
      "petCharacterBindings",
      "petModels",
      "templateDefinitions",
      "templatePackages",
      "templateInstances",
      "browserRecordings",
      "libraryItems",
      "libraryFolders",
      "libraryCollections",
      "libraryAssets",
      "botDefinitions",
      "botInstallations",
      "siteProjects",
      "siteVersions",
      "siteResources",
      "evalDatasets",
      "evalCases",
      "evalDatasetVersions",
      "traceAnnotations",
      "chatGoals",
      "loops",
      "agentPlans",
      "workflowApps",
    ] satisfies (keyof BackupPayloadV3)[]) {
      delete payload[key]
    }
  }
  if (!scope.artifacts) {
    delete payload.artifacts
    delete payload.artifactVersions
    delete payload.artifactPublications
    delete payload.artifactAppData
    delete payload.artifactAppDataSnapshots
  }
  if (!includeCoreData && !scope.artifacts) delete payload.contextComments
  if (!includePlugins) {
    delete payload.plugins
    delete payload.pluginPermissions
    delete payload.pluginReviews
    delete payload.pluginAnalytics
    delete payload.pluginInstallOrigins
    delete payload.pluginCogsets
    delete payload.pluginCogsetState
    delete payload.cogpackInstalls
  }

  return {
    payload,
    settingsRow,
    sessionAssets: await readSessionAssets(db, exportedSessionIds),
    mediaHashes: [...emittedMessageMediaHashes, ...ownedMediaHashes],
  }
}

/** Pretty-printed JSON serialization of a backup package. */
/** Any package serializes the same way, including one a plugin holds as an `OpaqueBackupPackage`. */
export function serializePackage(pkg: OpaqueBackupPackage): string {
  return JSON.stringify(pkg, null, 2)
}

/**
 * Stable filename with a hashed account/database owner (`.cbk` = cognia backup).
 * Encrypted variants append `.enc.cbk`. A stable installation id also isolates
 * devices that serve the same account and runtime target.
 */
export function defaultExportFileName(
  now: Date = new Date(),
  mode: "plain" | "encrypted" = "plain",
  deviceId?: string
): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  const ext = mode === "encrypted" ? "enc.cbk" : "cbk"
  return `cognia-backup-${y}-${m}-${d}-owner-${backupOwner(deviceId)}.${ext}`
}

export const __TESTING__ = { APP_VERSION }

/** Legacy share/remote envelopes require a contiguous JSON string and AES buffer. */
export class BackupRequiresStreamError extends Error {
  constructor() {
    super(
      "This backup is too large for a share link or this remote destination. Export a local streaming backup from Settings → Data to retain every attachment."
    )
    this.name = "BackupRequiresStreamError"
  }
}

async function assertLegacyBackupFits(options: ExportOptions): Promise<void> {
  if (!options.includeSessions) return
  const db = getDb()
  const sessionIds = new Set(
    filterExposedSessions(await db.sessions.toArray(), "standard-export").map((row) => row.id)
  )
  const sizes = new Map<string, number>()
  let total = 0
  const add = (key: string, size: number) => {
    if (sizes.has(key)) return
    sizes.set(key, size)
    total += size
    // Base64, canonical JSON, ciphertext and transport serialization coexist in legacy callers.
  }
  await db.messageMediaRefs.each((ref) => {
    const asset = ref.sessionAsset
    if (asset && sessionIds.has(ref.sessionId) && asset.sourceRetained !== false)
      add(`source:${asset.contentHash}`, asset.byteSize)
  })
  if (total > 32 * 1024 * 1024) throw new BackupRequiresStreamError()
  const hashes = new Set<string>()
  if (sessionIds.size)
    await db.messages
      .where("sessionId")
      .anyOf([...sessionIds])
      .each((message) => {
        for (const hash of collectMessageMediaHashes(message.parts)) hashes.add(hash)
      })
  for (const hash of hashes) {
    const media = await db.messageMedia.get(hash)
    if (!media) continue // The source exporter reports missing bytes as an error.
    add(`media:${hash}`, media.byteSize)
    if (media.thumbBlob) add(`thumb:${hash}`, media.thumbBlob.size)
    if (media.originalBlob) add(`original:${hash}`, media.originalBlob.size)
    if (total > 32 * 1024 * 1024) throw new BackupRequiresStreamError()
  }
}

function assertLegacyPayloadFits(payload: unknown): void {
  let characters = 0
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      characters += value.length + 2
      if (characters > 64 * 1024 * 1024) throw new BackupRequiresStreamError()
      for (let index = 0; index < value.length; index++) {
        const code = value.charCodeAt(index)
        if (code < 32) characters += 5
        else if (code === 34 || code === 92) characters += 1
      }
    } else if (value && typeof value === "object") {
      characters += 2
      if (Array.isArray(value)) {
        for (const row of value) {
          characters += 1
          visit(row)
        }
      } else {
        for (const [key, row] of Object.entries(value)) {
          characters += key.length + 4
          visit(row)
        }
      }
    } else characters += 24
    if (characters > 64 * 1024 * 1024) throw new BackupRequiresStreamError()
  }
  visit(payload)
}
