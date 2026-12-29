/**
 * What an export reads, and when. Both writers (`build-package.ts` and
 * `build-stream.ts`) take their scope and their database reads from here.
 */
import type { AppSettings } from "@cognia/agent-config-types"
import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"
import type { CogniaDB } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import type { CoreTableName } from "@/lib/data-governance/table-catalog"
import { AUTHORED_CONTENT_TABLES } from "./authored-content"
import type { BackupStreamSection } from "./stream-format"
import type { ExportOptions } from "./types"

/** The selection with every default applied. */
export interface ExportScope {
  builtIns: boolean
  sessions: boolean
  settings: boolean
  coreData: boolean
  memories: boolean
  plugins: boolean
  localStorage: boolean
  /** Decides every carrier of an artifact: its tables, its store snapshot and what is attached to it. */
  artifacts: boolean
}

export function exportScope(options: ExportOptions): ExportScope {
  const coreData = options.includeCoreData ?? true
  return {
    builtIns: options.includeBuiltIns ?? false,
    sessions: options.includeSessions,
    settings: options.includeSettings ?? true,
    coreData,
    memories: coreData && (options.includeMemories ?? true),
    plugins: options.includePlugins ?? true,
    localStorage: options.includeLocalStorage ?? true,
    // Artifacts are part of the core data unless the caller decides on them.
    artifacts: options.includeArtifacts ?? coreData,
  }
}

/** Comments go where the thing they are about goes. */
export function isCommentExported(scope: ExportScope, row: { resourceKind: string }): boolean {
  return row.resourceKind === "artifact" ? scope.artifacts : scope.coreData
}

/** The Files page is core data; its entry for an artifact needs the artifact too. */
export function isLibraryItemExported(scope: ExportScope, row: { kind: string }): boolean {
  return scope.coreData && (scope.artifacts || row.kind !== "artifact")
}

// Not `messageMedia`: a hash never names other bytes, so they are read later.
const MEDIA_TABLES = ["messageMediaRefs"] as const

const TABLES = {
  settings: [
    "settings",
    "providerProfiles",
    "deploymentProfiles",
    "transportProfiles",
    "profileStoreMeta",
  ],
  coreData: [
    ...AUTHORED_CONTENT_TABLES,
    "issueCounters",
    "characters",
    "skills",
    "skillResources",
    "teams",
    "promptPresets",
    "mcpServers",
    "workspaceApprovals",
    "canvasDocuments",
    "canvasVersions",
    "canvasComments",
    "contextComments",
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
    "chatTemplates",
    "documentTemplates",
    "promptOverrides",
    "promptOverrideRevisions",
    "petState",
    "petCharacterBindings",
    "petModels",
    "scheduledTasks",
    "templateDefinitions",
    "templatePackages",
    "templateInstances",
    "browserRecordings",
    "libraryItems",
    "libraryFolders",
    "libraryCollections",
    "botDefinitions",
    "botInstallations",
    "siteProjects",
    "siteVersions",
    "siteResources",
    "evalDatasets",
    "evalCases",
    "evalDatasetVersions",
    "workflowApps",
    "traceAnnotations",
    "chatGoals",
    "loops",
    "agentPlans",
    "mediaGenerationJobs",
    "retrievalProfiles",
    "retrievalEncryptedContent",
    "retrievalTombstones",
    ...MEDIA_TABLES,
  ],
  artifacts: [
    "artifacts",
    "artifactVersions",
    "artifactPublications",
    "artifactAppData",
    "artifactAppDataSnapshots",
    "contextComments",
  ],
  memories: ["memories", "memoryEvidence", "memoryJobs", "memoryAuditEvents"],
  sessions: [
    "sessions",
    "messages",
    "sessionState",
    "conversationOverrides",
    // The person a platform message's marks belong to.
    "adapterInstances",
    // A conversation's project and folder come along without the rest of the core data.
    "projects",
    "sessionFolders",
    "mediaGenerationJobs",
    "retrievalProfiles",
    "retrievalEncryptedContent",
    "retrievalTombstones",
    ...MEDIA_TABLES,
  ],
  plugins: [
    "plugins",
    "pluginPermissions",
    "pluginReviews",
    "pluginAnalytics",
    "pluginInstallOrigins",
    "pluginStorage",
    "pluginCogsets",
    "pluginCogsetState",
    "cogpackInstalls",
  ],
} as const satisfies Partial<Record<keyof ExportScope, readonly CoreTableName[]>>

function tablesOf(scope: ExportScope): CoreTableName[] {
  const selected = (Object.keys(TABLES) as (keyof typeof TABLES)[]).filter((part) => scope[part])
  return [...new Set(selected.flatMap((part): readonly CoreTableName[] => TABLES[part]))]
}

/** `db` with every table bound to one transaction. A table outside it throws. */
function boundTo(
  db: CogniaDB,
  transaction: { table: (name: string) => unknown },
  names: ReadonlySet<string>
): CogniaDB {
  return new Proxy(db, {
    get(target, property) {
      if (property === "table") return (name: string) => transaction.table(name)
      if (typeof property === "string" && names.has(property)) return transaction.table(property)
      return Reflect.get(target, property, target) as unknown
    },
  })
}

/**
 * Run `read` against the named tables as they are at one moment. A page read in
 * a transaction of its own can pair a conversation from before an edit with
 * messages from after it, in a file nothing marks as damaged.
 *
 * IndexedDB commits a transaction as soon as nothing is pending on it, so
 * `read` may await only `snapshot` and plain computation: no crypto, no Blob
 * bytes, no writer. Changes to the same tables wait until `read` is done.
 */
export function readAtOneMoment<T>(
  db: CogniaDB,
  names: readonly string[],
  read: (snapshot: CogniaDB) => Promise<T>
): Promise<T> {
  const tableNames = new Set<string>(db.tables.map((table) => table.name))
  return db.transaction(
    "r",
    names.map((name) => db.table(name)),
    (transaction) => read(boundTo(db, transaction, tableNames))
  )
}

const SETTINGS_ATTEMPTS = 5

/**
 * `readAtOneMoment` for the tables of a whole backup, with its settings.
 * `holdSection` keeps what `read` returns until the writer is ready.
 */
export async function withExportSnapshot<T>(
  db: CogniaDB,
  scope: ExportScope,
  read: (snapshot: CogniaDB, settings: AppSettings | undefined) => Promise<T>
): Promise<T> {
  const names = tablesOf(scope)
  if (names.length === 0) return read(db, undefined)
  for (let attempt = 1; ; attempt += 1) {
    // Credentials are joined into the settings from outside IndexedDB, which
    // the transaction cannot wait for. Read them first, then prove the row is
    // still the one they were joined to.
    const before = scope.settings ? await db.settings.get("singleton") : undefined
    const settings = scope.settings ? await getSettings() : undefined
    const outcome = await readAtOneMoment(db, names, async (snapshot) => {
      const value = await read(snapshot, settings)
      const current = scope.settings ? await snapshot.settings.get("singleton") : undefined
      return { value, unchanged: JSON.stringify(current) === JSON.stringify(before) }
    })
    if (outcome.unchanged) return outcome.value
    if (attempt === SETTINGS_ATTEMPTS) throw new Error("backup_settings_kept_changing")
  }
}

/** Rows kept outside the JavaScript heap between the snapshot and a slow writer. */
export interface HeldSection {
  section: string
  body: Blob
}

export function holdSection({ section, rows }: BackupStreamSection): HeldSection {
  return { section, body: new Blob([JSON.stringify(rows)]) }
}

export async function releaseSection({ section, body }: HeldSection): Promise<BackupStreamSection> {
  const text = new TextDecoder().decode(await readBlobAsArrayBuffer(body))
  return { section, rows: JSON.parse(text) as unknown[] }
}
