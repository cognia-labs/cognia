// Per-domain export/import. Each domain serializes a single Dexie table to
// a small JSON file the user can email/upload/share without exposing their
// entire backup. Import merges by id under the user's chosen strategy
// (skip / overwrite / duplicate), respecting built-ins.

import type {
  AppSettings,
  Character,
  McpServer,
  Skill,
  SkillResource,
  SystemPromptPreset,
  Team,
} from "@cognia/agent-config-types"
import { APP_VERSION } from "@/lib/app-version"
import type { ChatTemplateRow } from "@/lib/db/chat-templates"
import type { DocumentTemplateRow } from "@/lib/db/document-templates"
import type { PluginAnalyticsRow, PluginPermissionRow, PluginRow } from "@/lib/db/plugin-types"
import {
  COGSET_STATE_ID,
  type CogpackInstallRow,
  type CogsetRow,
  type CogsetStateRow,
  type PluginInstallOriginRecord,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"
import { portableCogset, portableCogsetState } from "@/lib/data/apply-cogsets"
import { withPluginStorage } from "@/lib/db/plugin-storage"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { canvasCommentRowFromContext } from "@/lib/db/context-comments"
import { applyBackupPackage, type ApplyBackupExtras } from "@/lib/data/apply-package"
import {
  EXPORT_SCHEMA_VERSION,
  type BackupPackageV3,
  type BackupPayloadV3,
  type ImportMergeStrategy,
  type ImportSummary,
} from "@/lib/data/types"
import { sha256Hex } from "@/lib/data/crypto"
import { readAtOneMoment } from "@/lib/data/export-snapshot"
import { captureRestoreTarget } from "@/lib/data/restore-target"
import { canonicalStringify } from "@/lib/data/migrate"
import { browserSnapshotStorage, DOMAIN_SNAPSHOT_MODULES } from "@/lib/data/snapshots/registry"
import type { LocalStorageSnapshot, SnapshotEnv, SnapshotModule } from "@/lib/data/snapshots/types"

export type DomainKey =
  | "skills"
  | "mcpServers"
  | "promptPresets"
  | "chatTemplates"
  | "documentTemplates"
  | "scheduledTasks"
  | "characters"
  | "teams"
  | "settingsTheme"
  | "canvas"
  | "a2ui"
  | "externalAgents"
  | "customModes"
  | "agentTeamsLayout"
  | "agentRuntime"
  | "customThemes"
  | "artifacts"
  | "a2uiSurfaces"
  | "canvasKeybindings"
  | "canvasComments"
  | "canvasSettings"
  | "schedulerPrefs"
  | "plugins"

export interface DomainExportFile {
  version: "cognia-domain-1.0"
  domain: DomainKey
  exportedAt: string
  appVersion: string
  payload: BackupPayloadV3
}

/**
 * What a domain owns. Export, preview and import read a payload only through
 * `projectDomainPayload`, so a file cannot carry or write anything else,
 * whatever it contains.
 */
export interface DomainContents {
  /** The payload sections of the domain. */
  sections: readonly (keyof BackupPayloadV3)[]
  /** The only fields of the settings row it owns, for a domain with `settings`. */
  settingsFields?: readonly Exclude<keyof AppSettings, "id">[]
  /** The only persisted stores it owns, for a domain with `localStorageSnapshots`. */
  snapshotKeys?: readonly string[]
}

export interface DomainSpec {
  key: DomainKey
  /** UI label key under `settings.data.domain.<key>.title`. */
  labelKey: string
  /**
   * Human-readable label for plugin-contributed specs. Builtins leave this
   * unset and are translated via `labelKey`; a plugin has no entry in the
   * app's message catalog, so without this its row would render the raw key
   * path. The UI prefers `displayName` when present.
   */
  displayName?: string
  contents: DomainContents
  /**
   * Read the domain from `db`, which holds the tables of its sections at one
   * moment: await nothing else. Returns the v3 payload subset.
   */
  read: (db: CogniaDB) => Promise<BackupPayloadV3>
  /** Default merge strategy applied when the user hasn't picked one. */
  defaultStrategy: ImportMergeStrategy
}

function makeSpec(
  key: DomainKey,
  labelKey: string,
  contents: DomainContents,
  read: DomainSpec["read"],
  defaultStrategy: ImportMergeStrategy = "skip"
): DomainSpec {
  return { key, labelKey, contents, read, defaultStrategy }
}

/** Wrap a {@link SnapshotModule} as a domain spec. The exported file
 * carries a single-key `localStorageSnapshots` map so the rest of the
 * pipeline (apply / import) reuses the existing v3 path. */
function makeSnapshotSpec(
  key: DomainKey,
  labelKey: string,
  module: SnapshotModule,
  defaultStrategy: ImportMergeStrategy = "overwrite"
): DomainSpec {
  return makeSpec(
    key,
    labelKey,
    { sections: ["localStorageSnapshots"], snapshotKeys: [module.key] },
    async () => {
      const storage = browserSnapshotStorage()
      if (!storage) return {}
      const env: SnapshotEnv = { storage }
      const snap = module.read(env)
      if (!snap) return {}
      const localStorageSnapshots: Record<string, LocalStorageSnapshot> = {
        [module.key]: snap,
      }
      return { localStorageSnapshots }
    },
    defaultStrategy
  )
}

const SNAPSHOT_DOMAIN_KEYS: Record<string, DomainKey> = {
  "cognia-external-agents": "externalAgents",
  "cognia-custom-modes": "customModes",
  "cognia-agent-teams": "agentTeamsLayout",
  "cognia-next.agent-runtime": "agentRuntime",
  "cognia-custom-themes": "customThemes",
  "cognia-a2ui-surfaces": "a2uiSurfaces",
  "cognia-canvas-keybindings": "canvasKeybindings",
  "cognia-canvas-comments": "canvasComments",
  "cognia-canvas-settings": "canvasSettings",
  "cognia-scheduler": "schedulerPrefs",
}

const PLUGINS_SECTIONS = [
  "plugins",
  "pluginPermissions",
  "pluginAnalytics",
  "pluginInstallOrigins",
  "pluginCogsets",
  "pluginCogsetState",
  "cogpackInstalls",
] as const

const ARTIFACTS_SECTIONS = [
  "artifacts",
  "artifactVersions",
  "artifactPublications",
  "artifactAppData",
  "artifactAppDataSnapshots",
] as const

const CANVAS_SECTIONS = [
  "canvasDocuments",
  "canvasVersions",
  "canvasComments",
  "canvasSessions",
] as const

const A2UI_SECTIONS = ["a2uiApps", "a2uiTemplates", "a2uiEventHistory"] as const

export const DOMAIN_TRANSFERS: DomainSpec[] = [
  makeSpec("skills", "skills", { sections: ["skills", "skillResources"] }, async (db) => {
    // IndexedDB doesn't reliably index booleans; filter in memory.
    const allSkills = (await db.skills.toArray()) as Skill[]
    const userSkills = allSkills.filter((s) => !s.isBuiltIn)
    const userIds = userSkills.map((s) => s.id)
    const allResources = (await db.skillResources.toArray()) as SkillResource[]
    const resources = allResources.filter((r) => userIds.includes(r.skillId))
    return { skills: userSkills, skillResources: resources }
  }),
  makeSpec("mcpServers", "mcp", { sections: ["mcpServers"] }, async (db) => {
    return { mcpServers: (await db.mcpServers.toArray()) as McpServer[] }
  }),
  makeSpec("promptPresets", "presets", { sections: ["promptPresets"] }, async (db) => {
    // Only carry user-created rows. Built-ins are re-seeded locally on
    // every launch via `seedBuiltInPresets`, so shipping them in an export
    // would bloat the file and risk overwriting locally-tuned seed copy
    // when the import lands.
    const all = (await db.promptPresets.toArray()) as SystemPromptPreset[]
    return {
      promptPresets: all.filter((p) => p.isBuiltIn !== true),
    }
  }),
  makeSpec("chatTemplates", "chatTemplates", { sections: ["chatTemplates"] }, async (db) => {
    // Everything, unfiltered: there are no built-in chat templates, and the
    // usage counters travel with the row because they are what orders the `/`
    // menu on the far side.
    return { chatTemplates: (await db.chatTemplates.toArray()) as ChatTemplateRow[] }
  }),
  makeSpec(
    "documentTemplates",
    "documentTemplates",
    { sections: ["documentTemplates"] },
    async (db) => {
      // Everything: the built-in document templates are code, never rows.
      return {
        documentTemplates: (await db.documentTemplates.toArray()) as DocumentTemplateRow[],
      }
    }
  ),
  makeSpec("scheduledTasks", "scheduledTasks", { sections: ["scheduledTasks"] }, async (db) => {
    // Stored rows, unconverted. The scheduler's deserializer is a lossy view by
    // design (it applies load-time defaults), so exporting through it would
    // bake this build's defaults into the archive.
    return { scheduledTasks: await db.scheduledTasks.toArray() }
  }),
  makeSpec("characters", "characters", { sections: ["characters"] }, async (db) => {
    const characters = await db.characters.toArray()
    return { characters: characters.filter((c: Character) => !c.isBuiltIn) }
  }),
  makeSpec("teams", "teams", { sections: ["teams"] }, async (db) => {
    const teams = await db.teams.toArray()
    return { teams: teams.filter((t: Team) => !t.isBuiltIn) }
  }),
  makeSpec("plugins", "plugins", { sections: PLUGINS_SECTIONS }, async (db) => {
    const [
      plugins,
      pluginPermissions,
      pluginAnalytics,
      pluginInstallOrigins,
      pluginCogsets,
      pluginCogsetState,
      cogpackInstalls,
    ] = (await Promise.all([
      db.plugins.toArray(),
      db.pluginPermissions.toArray(),
      db.pluginAnalytics.toArray(),
      db.pluginInstallOrigins.toArray(),
      db.pluginCogsets.toArray(),
      db.pluginCogsetState.get(COGSET_STATE_ID),
      db.cogpackInstalls.toArray(),
    ])) as [
      PluginRow[],
      PluginPermissionRow[],
      PluginAnalyticsRow[],
      PluginInstallOriginRecord[],
      CogsetRow[],
      CogsetStateRow | undefined,
      CogpackInstallRow[],
    ]
    // Don't carry built-in plugins (re-seeded locally) or marketplace
    // review caches (remote-derived). Keep permissions/jobs/analytics only
    // for user-installed plugins so the export stays self-contained.
    const userPlugins = await withPluginStorage(
      db,
      plugins.filter((p) => p.source !== "builtin")
    )
    const userIds = new Set(userPlugins.map((p) => p.id))
    return {
      plugins: userPlugins,
      pluginPermissions: pluginPermissions.filter((r) => userIds.has(r.pluginId)),
      pluginAnalytics: pluginAnalytics.filter((r) => userIds.has(r.pluginId)),
      pluginInstallOrigins: pluginInstallOrigins.filter((r) => userIds.has(r.pluginId)),
      // Cogsets name built-ins too (ADR-0209), so they travel whole.
      pluginCogsets: pluginCogsets.map(portableCogset),
      pluginCogsetState: portableCogsetState(pluginCogsetState),
      cogpackInstalls,
    }
  }),
  makeSpec("artifacts", "artifacts", { sections: ARTIFACTS_SECTIONS }, async (db) => {
    const [
      artifacts,
      artifactVersions,
      artifactPublications,
      artifactAppData,
      artifactAppDataSnapshots,
    ] = await Promise.all([
      db.artifacts.toArray(),
      db.artifactVersions.toArray(),
      db.artifactPublications.toArray(),
      db.artifactAppData.toArray(),
      db.artifactAppDataSnapshots.toArray(),
    ])
    // An installed app's publications and data go with its source.
    return {
      artifacts,
      artifactVersions,
      artifactPublications,
      artifactAppData,
      artifactAppDataSnapshots,
    }
  }),
  makeSpec("canvas", "canvas", { sections: CANVAS_SECTIONS }, async (db) => {
    const [canvasDocuments, canvasVersions, comments, canvasSessions] = await Promise.all([
      db.canvasDocuments.toArray(),
      db.canvasVersions.toArray(),
      db.contextComments.where("resourceKind").equals("canvas-document").toArray(),
      db.canvasSessions.toArray(),
    ])
    return {
      canvasDocuments,
      canvasVersions,
      canvasComments: comments.map(canvasCommentRowFromContext),
      canvasSessions,
    }
  }),
  makeSpec("a2ui", "a2ui", { sections: A2UI_SECTIONS }, async (db) => {
    const [a2uiApps, a2uiTemplates, a2uiEventHistory] = await Promise.all([
      db.a2uiApps.toArray(),
      db.a2uiTemplates.toArray(),
      db.a2uiEventHistory.toArray(),
    ])
    // Built-in apps stay locally seeded; surfaces are runtime-only.
    return {
      a2uiApps: a2uiApps.filter((a) => !a.isBuiltIn),
      a2uiTemplates,
      a2uiEventHistory,
    }
  }),
  makeSpec(
    "settingsTheme",
    "theme",
    {
      sections: ["settings"],
      settingsFields: ["theme", "fontScale", "language", "reduceMotion"],
    },
    async (db) => {
      const settings = await db.settings.get("singleton")
      return settings ? { settings } : {}
    },
    "overwrite"
  ),
  // Snapshot-backed domains (one per non-UI Zustand persist store). The UI
  // store is intentionally excluded — it's window-layout state that the
  // user shouldn't be exporting separately.
  ...DOMAIN_SNAPSHOT_MODULES.map((module) => {
    const domainKey = SNAPSHOT_DOMAIN_KEYS[module.key]
    if (!domainKey) {
      throw new Error(
        `SNAPSHOT_DOMAIN_KEYS missing entry for ${module.key} — register it in domain/index.ts`
      )
    }
    // The module's own labelKey targets `settings.data.snapshots.*`; domain
    // rows translate under `settings.data.domain.<labelKey>`, so reuse the
    // domain key here.
    return makeSnapshotSpec(domainKey, domainKey, module)
  }),
]

// §A-5 — runtime overlay so plugins (and the schema-v15 plugins domain that
// will be added once the plugin tables exist) can contribute domain transfer
// specs at runtime. Static specs in DOMAIN_TRANSFERS take precedence so a
// plugin cannot accidentally shadow a builtin transfer.
interface RegisteredDomain {
  spec: DomainSpec
  pluginId?: string
}

const dynamicDomains: RegisteredDomain[] = []

/**
 * Register a domain transfer spec at runtime. Plugins call this through the
 * plugin manager; tests call it directly. Only called for keys absent from
 * the static `DOMAIN_TRANSFERS` array — registering a key that already has
 * a static entry is allowed but the static entry wins on lookup.
 */
export function registerDomainTransfer(spec: DomainSpec, opts?: { pluginId?: string }): void {
  dynamicDomains.push({ spec, pluginId: opts?.pluginId })
}

/**
 * Drop every dynamically registered domain transfer tagged with `pluginId`.
 * Returns the number of specs removed.
 */
export function unregisterDomainTransfersByPlugin(pluginId: string): number {
  let removed = 0
  for (let i = dynamicDomains.length - 1; i >= 0; i -= 1) {
    if (dynamicDomains[i].pluginId === pluginId) {
      dynamicDomains.splice(i, 1)
      removed += 1
    }
  }
  return removed
}

/** Test-only escape hatch for cleaning up the dynamic overlay between tests. */
export function __resetDynamicDomainsForTesting(): void {
  dynamicDomains.length = 0
}

/**
 * Returns every domain spec available to the export/import flows: the static
 * builtins plus any plugin-contributed specs. Used by the domain-transfer UI
 * to render the per-domain checklist; per-domain code paths still call
 * `getDomain(key)` for a single lookup.
 */
export function getAllDomainTransfers(): DomainSpec[] {
  return [...DOMAIN_TRANSFERS, ...dynamicDomains.map((d) => d.spec)]
}

export function getDomain(key: DomainKey): DomainSpec | undefined {
  // Static wins; fall through to dynamic so plugin-registered keys (e.g.,
  // a plugin's own settings table) resolve too.
  return (
    DOMAIN_TRANSFERS.find((d) => d.key === key) ??
    dynamicDomains.find((d) => d.spec.key === key)?.spec
  )
}

function requireDomain(key: DomainKey): DomainSpec {
  const spec = getDomain(key)
  if (!spec) throw new Error(`Unknown domain: ${key}`)
  return spec
}

function pickOwn(source: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!source || typeof source !== "object") return undefined
  const entries = keys.flatMap((key) => {
    const value = Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined
    return value === undefined ? [] : [[key, value] as const]
  })
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

/** The part of `payload` the domain owns; everything else is dropped. */
export function projectDomainPayload(key: DomainKey, payload: BackupPayloadV3): BackupPayloadV3 {
  const { sections, settingsFields = [], snapshotKeys = [] } = requireDomain(key).contents
  const projected = pickOwn(payload, sections) ?? {}
  if (projected.settings !== undefined) {
    const fields = pickOwn(projected.settings, settingsFields)
    if (fields) projected.settings = { id: "singleton", ...fields }
    else delete projected.settings
  }
  if (projected.localStorageSnapshots !== undefined) {
    const snapshots = pickOwn(projected.localStorageSnapshots, snapshotKeys)
    if (snapshots) projected.localStorageSnapshots = snapshots
    else delete projected.localStorageSnapshots
  }
  return projected as BackupPayloadV3
}

function readDomain(spec: DomainSpec): Promise<BackupPayloadV3> {
  const db = getDb()
  // Canvas comments are rows of the comment table every resource shares, and a
  // plugin's row carries its `ctx.storage` values.
  const tables = spec.contents.sections
    .flatMap((section): string[] => {
      if (section === "canvasComments") return ["contextComments"]
      return section === "plugins" ? ["plugins", "pluginStorage"] : [section]
    })
    .filter((name) => db.tables.some((table) => table.name === name))
  return tables.length > 0 ? readAtOneMoment(db, tables, spec.read) : spec.read(db)
}

/** Build an exportable JSON file for a single domain. */
export async function buildDomainExport(key: DomainKey): Promise<DomainExportFile> {
  const payload = projectDomainPayload(key, await readDomain(requireDomain(key)))
  return {
    version: "cognia-domain-1.0",
    domain: key,
    exportedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    payload,
  }
}

export function serializeDomainFile(file: DomainExportFile): string {
  return JSON.stringify(file, null, 2)
}

export function detectDomainFile(input: unknown): input is DomainExportFile {
  if (!input || typeof input !== "object") return false
  const obj = input as { version?: unknown; domain?: unknown; payload?: unknown }
  return (
    obj.version === "cognia-domain-1.0" &&
    typeof obj.domain === "string" &&
    !!obj.payload &&
    typeof obj.payload === "object"
  )
}

/**
 * Apply a domain file under the chosen merge strategy. Reuses the backup
 * engine. `expectedScope` is the database the file was chosen for.
 */
export async function applyDomainImport(
  file: DomainExportFile,
  strategy: ImportMergeStrategy,
  extras: Pick<ApplyBackupExtras, "expectedScope"> = {}
): Promise<ImportSummary> {
  const scope = extras.expectedScope ?? captureRestoreTarget()
  const payload = projectDomainPayload(file.domain, file.payload)
  // Wrap the domain payload as a v3 package so we can reuse `applyBackupPackage`
  // — same merge logic, same built-in protection, same transactional safety.
  const pkg: BackupPackageV3 = {
    version: "3.0",
    manifest: {
      version: "3.0",
      schemaVersion: EXPORT_SCHEMA_VERSION,
      traceId: "domain-import-" + Math.random().toString(36).slice(2, 10),
      exportedAt: file.exportedAt,
      appVersion: file.appVersion,
      backend: "web-dexie",
      integrity: {
        algorithm: "SHA-256",
        checksum: await sha256Hex(canonicalStringify(payload)),
      },
    },
    payload,
  }
  return applyBackupPackage(
    pkg,
    { mergeStrategy: strategy, includeSessions: false, includeApiKey: false },
    {
      expectedScope: scope,
      settingsFieldsOnly: true,
      // Other agents' config files follow the MCP servers, which only that domain touches.
      ...(payload.mcpServers ? {} : { projectMcp: async () => [] }),
    }
  )
}

export function defaultDomainFileName(key: DomainKey, now: Date = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  return `cognia-${key}-${y}-${m}-${d}.json`
}
