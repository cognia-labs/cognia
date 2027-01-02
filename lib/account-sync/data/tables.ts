/**
 * What account sync replicates, field by field (ADR-0215 §7, phase 3).
 *
 * Every field of every synced row type is classified here, and the maps are
 * typed against the row types: a field added to `ChatSession`, `StoredMessage`,
 * `Character`, `Skill` or `Memory` fails the typecheck until someone decides
 * whether it syncs, and since which schema version ({@link SyncedSince}).
 * `local` fields stay on the device that wrote them:
 *
 * - device facts: paths, sandboxes, runtime and SDK session ids, connector
 *   bindings (connectors move with execution leases, phase 4), import mirrors
 *   of this machine's files, handoff locks, usage counters, the vector index;
 * - references to tables account sync does not carry yet (projects, folders,
 *   teams, squads, issues, knowledge bases, MCP servers, workflows, plugins,
 *   provider accounts), which would dangle on another device.
 *
 * Settings are the singleton split per key: a key syncs when
 * `SETTINGS_SYNC` classifies it `shared` (already cleared to cross devices and
 * free of credentials); `desktop-only` and `device-local` keys stay put until
 * they get an account-sync classification of their own.
 */

import type {
  AppSettings,
  Character,
  ChatSession,
  SessionFolder,
  Skill,
  StoredMessage,
  SystemPromptPreset,
} from "@cognia/agent-config-types"
import { SETTINGS_SYNC } from "@cognia/agent-config-types/settings-sync"
import type { SessionDesktopWindow } from "@/lib/automation/desktop-window"
import type { ChatTemplateRow } from "@/lib/db/chat-templates"
import type { PromptOverrideBindingRow } from "@/lib/db/prompt-overrides"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { Memory } from "@cognia/plugin-contract/types/memory/memory"

import type { SyncedTableName } from "./types"

/**
 * The newest sync schema this build reads (protocol §9): raise it when a
 * synced field is added or starts syncing, or a settings key changes how it
 * merges, and give that field the new number below. An op from a higher
 * version is parked until this build is updated, so an older build never drops
 * what it cannot read. What this build sends carries the lowest version that
 * reads the row ({@link rowSchemaVersion}), so a new field holds back only the
 * rows that have it.
 *
 * 2: session creator provenance.
 * 3: settings keys merged by property ({@link SETTINGS_MERGED_BY_PROPERTY}).
 * 4: GA 11-table organizational expansion (`projects`, `sessionFolders`,
 *    `promptPresets`, `promptOverrides`, `chatTemplates`) and unlocked
 *    `projectId` / `folderId` / `activePresetId` foreign keys + project memories.
 * 5: a preset's `providerId`.
 * 6: a theme of its own for dark mode (`darkModeTheme`).
 */
export const SYNC_SCHEMA_VERSION = 6

/**
 * The first sync schema whose every build applies the field. A field added
 * without a raise belongs to the next version: builds of the version it was
 * added under may lack it. Never lower a number or reuse a version for a new
 * field once a build with it may be on someone's device: that build would take
 * the op and lose the field.
 */
export type SyncedSince = 1 | 2 | 3 | 4 | 5 | typeof SYNC_SCHEMA_VERSION

/**
 * A number: the field syncs, since that schema. `key`: the row id, carried as
 * the op's `id`, never as a field.
 */
export type FieldPolicy = SyncedSince | "local" | "key"

/**
 * Rows a table keeps on the device whatever their fields, named for the
 * account page (`describeSyncedTables`). `built-in`: items every device seeds
 * for itself. `tables.test.ts` pins that `syncsRow` filters exactly these.
 */
export type RowExclusion = "built-in"

export interface TablePolicy {
  table: SyncedTableName
  cls: "content" | "settings"
  /** Field name → policy. */
  fields: Readonly<Record<string, FieldPolicy>>
  /** Rows that never leave the device, whatever their fields. */
  syncsRow: (row: Record<string, unknown>) => boolean
  /** What `syncsRow` keeps on the device, or null when every row syncs. */
  excludes: RowExclusion | null
  /**
   * Whether a whole-row write is diffed against the previous row. Messages are
   * not: they are rewritten while streaming and written by one device, so every
   * synced field of a written message is sent, and the previous row (with its
   * whole transcript part list) is not decrypted on every write.
   */
  diff: boolean
}

const SESSION_FIELDS = {
  id: "key",
  title: 1,
  titleAuto: 1,
  kind: 1,
  visibility: 1,
  origin: 1,
  // Provenance is portable; the marker grants no ownership of plugin turns.
  programmaticCreator: 2,
  characterId: 1,
  disabledSkillIds: 1,
  trialSkillId: 1,
  memoryUse: 1,
  memoryLearn: 1,
  messageDisplayOverride: 1,
  executionPolicy: 1,
  // Reading provider ids and corpus bindings belong to this device's runtime.
  knowledgeReading: "local",
  permissionMode: 1,
  pinned: 1,
  manualOrder: 1,
  manualOrderSection: 1,
  lastMessagePreview: 1,
  lastMessageAt: 1,
  model: 1,
  providerOverride: 1,
  // A member partition's Host-bundled runtime; meaningless on another device.
  agentRuntimeId: "local",
  systemPrompt: 1,
  scratchpad: 1,
  roomSettings: 1,
  activeBranchByGroup: 1,
  parentSessionId: 1,
  crossSessionInboundPolicy: 1,
  branchedFromMessageId: 1,
  branchKind: 1,
  branchSeed: 1,
  bareMode: 1,
  debugMode: 1,
  briefMode: 1,
  outputStyle: 1,
  customOutputStyle: 1,
  compactionOverride: 1,
  maxThinkingTokens: 1,
  effort: 1,
  thinkingLevel: 1,
  toolFilter: 1,
  archivedAt: 1,
  createdAt: 1,
  updatedAt: 1,
  // References to `projects`, `sessionFolders` and `promptPresets`, which sync since then.
  projectId: 4,
  issueId: "local",
  teamId: "local",
  squadId: "local",
  folderId: 4,
  activePresetId: 4,
  accountId: "local",
  // Unattended turn ownership names this host's plugin or Bot installation.
  agentTurnOwner: "local",
  // A plugin's agent session runs on, and is paid for by, this host.
  agentBudget: "local",
  projectRole: "local",
  projectThread: "local",
  // The thread PR watch's pointer, kept current on the device that watches it.
  pullRequest: "local",
  // An agent draft names this device's MCP servers, knowledge bases and
  // runtime (ADR-0220); a builder row without it is not listed as a draft.
  agentBuilder: "local",
  // This device's runtime and machine.
  runtimeExtensions: "local",
  transcriptRevision: "local",
  executionContext: "local",
  // The Host and workspace a built-in session targets name this device's Host
  // registry (ADR-0244 I8); another device picks its own on first send.
  hostBinding: "local",
  surfaceBinding: "local",
  surfaceBindingKey: "local",
  // A side chat's edit grant and the parent context its SDK session already
  // holds are both about this device's run, like the binding above.
  asideWriteAccess: "local",
  asideContextCursor: "local",
  asidePinnedParentMessageIds: "local",
  asideParentClearedAt: "local",
  // The window its work may use is one of this computer's.
  desktopWindow: "local",
  powerPolicy: "local",
  sandboxEnabled: "local",
  workspaceConfinementEnabled: "local",
  computerUseTarget: "local",
  // Acceptance evidence authority names this Host's attached child session.
  managedAcceptance: "local",
  sandboxTier: "local",
  sandboxTierFollowsDefault: "local",
  workingDir: "local",
  workingSet: "local",
  // The engine conversation, its transcript fence and its visibility digest
  // prove only the engine memory retained on this Host.
  engineSession: "local",
  // The lane names a local agent or a paired Host's configuration, and the
  // composition's verified resume belongs to that lane: neither runs anywhere
  // else. Paired clients see both through companion sync of the Host's row.
  runtimeRef: "local",
  composition: "local",
  // How an official engine runs (ADR-0268 §2) names no process: the thread
  // keeps it on whichever device runs its Claude Code or Codex.
  engineMode: 5,
  externalAgentModels: "local",
  // Delivery authority is tied to the original local Host configuration.
  deliverySourceHosts: "local",
  attachedChild: "local",
  spawnedTask: "local",
  handoffSource: "local",
  cliHandoffReceipt: "local",
  handoffLock: "local",
  codexHandoff: "local",
  collaboration: "local",
  sharingAttempt: "local",
  // Connector conversations run where their connector runs (phase 4).
  platformBinding: "local",
  platformConversationKey: "local",
  integrationBinding: "local",
  integrationThreadKey: "local",
  // A mirror of this machine's agent transcripts.
  importFrozen: "local",
  importSource: "local",
  importSourceLabel: "local",
  importSourceVersion: "local",
  importSourceRevision: "local",
  importGraphRootId: "local",
  importLocator: "local",
  importTombstonedAt: "local",
  importOwnership: "local",
  importRuntimeBinding: "local",
  importRelation: "local",
  importLifecycle: "local",
  importCanonicalState: "local",
  importLossReport: "local",
  importSourceDigest: "local",
  importDiverged: "local",
  importDivergedAt: "local",
} as const satisfies Record<keyof ChatSession | keyof SessionDesktopWindow, FieldPolicy>

const MESSAGE_FIELDS = {
  id: "key",
  sessionId: 1,
  turnKey: 1,
  role: 1,
  parts: 1,
  senderId: 1,
  senderKind: 1,
  metadata: 1,
  createdAt: 1,
  workingSetSnapshot: "local",
  projectId: 4,
  collaboration: "local",
  platformMessageId: "local",
  platformConversationKey: "local",
} as const satisfies Record<keyof StoredMessage, FieldPolicy>

const CHARACTER_FIELDS = {
  id: "key",
  name: 1,
  description: 1,
  avatarColor: 1,
  avatarEmoji: 1,
  systemPrompt: 1,
  modelRouting: 1,
  executionPolicy: 1,
  memoryPolicy: 1,
  model: 1,
  providerId: 1,
  permissionMode: 1,
  allowedTools: 1,
  disallowedTools: 1,
  skillIds: 1,
  maxThinkingTokens: 1,
  bareMode: 1,
  debugMode: 1,
  briefMode: 1,
  outputStyle: 1,
  customOutputStyle: 1,
  compactionOverride: 1,
  instructionsOverride: 1,
  disablePluginTools: 1,
  toolFilter: 1,
  toolSearchRuntimeOverride: 1,
  variant: 1,
  // ADR-0237 harness sections: profile text and declarative rules, like the prompt.
  harness: 2,
  a2uiEnabled: 1,
  a2uiCatalogId: 1,
  enableComputerUse: 1,
  enableBrowserTools: 1,
  enableOcr: 1,
  enableBuiltInSkills: 1,
  sourcePluginId: 1,
  sourcePackId: 1,
  clonedFromPackCharacterId: 1,
  packVersionAtClone: 1,
  pristineSnapshot: 1,
  persona: 1,
  voiceProfile: 1,
  availableOnPlatforms: 1,
  isBuiltIn: 1,
  createdAt: 1,
  updatedAt: 1,
  // References to tables account sync does not carry yet.
  knowledgeBaseIds: "local",
  knowledgeReading: "local",
  mcpServerIds: "local",
  pluginSkillIds: "local",
  accountIdOverride: "local",
  embeddingProviderId: "local",
  twinId: "local",
  twinSettings: "local",
  platformDefaults: "local",
  // This device's machine.
  sandboxEnabled: "local",
  workspaceConfinementEnabled: "local",
  sandboxTier: "local",
  sandboxPolicy: "local",
  workingDir: "local",
  computerUseSettings: "local",
  computerUseTarget: "local",
  avatarImage: "local",
  // An external agent id or host configuration id names this device's own.
  runtime: "local",
} as const satisfies Record<keyof Character, FieldPolicy>

const SKILL_FIELDS = {
  id: "key",
  slug: 1,
  name: 1,
  description: 1,
  compatibility: 1,
  metadata: 1,
  invocationPolicy: 1,
  context: 4,
  agent: 4,
  frontmatterExtensions: 1,
  codexOpenAiYaml: 1,
  content: 1,
  allowedTools: 1,
  tags: 1,
  isBuiltIn: 1,
  source: 1,
  status: 1,
  category: 1,
  version: 1,
  author: 1,
  license: 1,
  canonicalId: 1,
  marketplaceSkillId: 1,
  marketplaceHash: 1,
  kind: 1,
  createdAt: 1,
  updatedAt: 1,
  workflowId: "local",
  usageCount: "local",
  lastUsedAt: "local",
  validationErrors: "local",
  // The skill as a folder on this machine, and its sync with that folder.
  nativeDirectory: "local",
  syncOrigin: "local",
  syncFingerprint: "local",
  lastSyncedAt: "local",
  lastSyncError: "local",
} as const satisfies Record<keyof Skill, FieldPolicy>

const MEMORY_FIELDS = {
  id: "key",
  scope: 1,
  characterId: 1,
  agentId: 1,
  branch: 1,
  pathPattern: 1,
  type: 1,
  text: 1,
  key: 1,
  tags: 1,
  importance: 1,
  createdAt: 1,
  updatedAt: 1,
  version: 1,
  status: 1,
  invalidatedAt: 1,
  supersededById: 1,
  pinned: 1,
  provenance: 1,
  sourceSessionId: 1,
  sourceMessageId: 1,
  sourceChannel: 1,
  sourcePluginId: 1,
  evidenceState: 1,
  reviewStatus: 1,
  conflictWithIds: 1,
  contaminationState: 1,
  sensitivity: 1,
  confidence: 1,
  expiresAt: 1,
  staleness: 1,
  trustState: 1,
  sourceRevision: 1,
  evidenceHash: 1,
  extractor: 1,
  retrievalFeedback: 1,
  scopeRationale: 1,
  projectMemoryKind: 1,
  observedAt: 1,
  validatedAt: 1,
  revisionOf: 1,
  revisionReason: 1,
  revisedAt: 1,
  compactedAt: 1,
  beliefInputs: 1,
  projectId: 4,
  // Each device keeps (and rebuilds) its own vector index and access stats.
  vectorDocId: "local",
  // Certifies THIS device's vector index; another device must re-embed.
  vectorTextHash: "local",
  lastAccessedAt: "local",
  accessCount: "local",
} as const satisfies Record<keyof Memory, FieldPolicy>

const PROJECT_FIELDS = {
  id: "key",
  name: 4,
  pinned: 4,
  defaultCharacterId: 4,
  description: 4,
  customInstructions: 4,
  tags: 4,
  isArchived: 4,
  createdAt: 4,
  updatedAt: 4,
  metadata: 4,
  knowledgeSettings: 4,
  capabilityOverlay: 4,
  repository: 4,
  coordinator: 4,
  // Machine-bound filesystem mounts, local environments, counters, and consent.
  roots: "local",
  rootDir: "local",
  additionalDirs: "local",
  defaultEnvironmentId: "local",
  defaultExecutionLocation: "local",
  knowledgeBase: "local",
  sessionIds: "local",
  sessionCount: "local",
  messageCount: "local",
  lastAccessedAt: "local",
  terminalConfig: "local",
  pluginCogsetId: "local",
  workspaceProvisioning: "local",
} as const satisfies Record<keyof Project, FieldPolicy>

const SESSION_FOLDER_FIELDS = {
  id: "key",
  projectId: 4,
  name: 4,
  order: 4,
  createdAt: 4,
  updatedAt: 4,
} as const satisfies Record<keyof SessionFolder, FieldPolicy>

const PROMPT_PRESET_FIELDS = {
  id: "key",
  name: 4,
  content: 4,
  createdAt: 4,
  updatedAt: 4,
  description: 4,
  icon: 4,
  color: 4,
  category: 4,
  model: 4,
  providerId: 5,
  permissionMode: 4,
  effort: 4,
  allowedTools: 4,
  disallowedTools: 4,
  skillIds: 4,
  agentModeId: 4,
  isDefault: 4,
  isFavorite: 4,
  isBuiltIn: 4,
  sortOrder: 4,
  // Device-local MCP server ids, filesystem path, and usage stats.
  mcpServerIds: "local",
  workingDir: "local",
  usageCount: "local",
  lastUsedAt: "local",
} as const satisfies Record<keyof SystemPromptPreset, FieldPolicy>

const PROMPT_OVERRIDE_FIELDS = {
  id: "key",
  promptId: 4,
  scope: 4,
  targetId: 4,
  activeRevisionId: 4,
  draftRevisionId: 4,
  rev: 4,
  createdAt: 4,
  updatedAt: 4,
} as const satisfies Record<keyof PromptOverrideBindingRow, FieldPolicy>

const CHAT_TEMPLATE_FIELDS = {
  id: "key",
  name: 4,
  description: 4,
  body: 4,
  params: 4,
  launchSpec: 4,
  revision: 4,
  lastParams: 4,
  createdAt: 4,
  updatedAt: 4,
  usageCount: "local",
  lastUsedAt: "local",
} as const satisfies Record<keyof ChatTemplateRow, FieldPolicy>

type SharedSettingsKey = {
  [Key in keyof typeof SETTINGS_SYNC]: (typeof SETTINGS_SYNC)[Key]["category"] extends "shared"
    ? Key
    : never
}[keyof typeof SETTINGS_SYNC]

/** The settings keys that sync: exactly those `SETTINGS_SYNC` classifies `shared`. */
const SETTINGS_SINCE = {
  // Merged by property ({@link SETTINGS_MERGED_BY_PROPERTY}): an older build would
  // take a property for the whole value.
  profile: 3,
  costBudget: 1,
  defaultModel: 1,
  defaultSystemPrompt: 1,
  permissionMode: 1,
  defaultMaxThinkingTokens: 1,
  bareMode: 1,
  debugMode: 1,
  briefMode: 1,
  streamPartialMessages: 1,
  compaction: 1,
  instructions: 1,
  conversationTitle: 1,
  composerBehavior: 1,
  inlineQuestions: 1,
  conversationTimeline: 1,
  conversationSidebar: 1,
  theme: 1,
  fontScale: 1,
  language: 1,
  reduceMotion: 1,
  telemetryEnabled: 1,
  sttLanguage: 1,
  pinnedWorkflowIds: 1,
  sidebarLayout: 1,
  sessionSummaryCard: 1,
  mobileGlanceLayout: 2,
  notificationPreferences: 1,
  lastInboxViewedAt: 1,
  ttsProvider: 1,
  systemVoice: 1,
  openaiVoice: 1,
  geminiVoice: 1,
  edgeVoice: 1,
  elevenlabsVoice: 1,
  lmntVoice: 1,
  humeVoice: 1,
  cartesiaVoice: 1,
  deepgramVoice: 1,
  xiaomiVoice: 1,
  mistralVoiceId: 1,
  ttsEnabled: 1,
  ttsRate: 1,
  ttsPitch: 1,
  ttsVolume: 1,
  ttsAutoPlay: 1,
  searchEnabled: 1,
  searchMaxResults: 1,
  searchFallbackEnabled: 1,
  defaultSearchProvider: 1,
  evalSettings: 1,
  colorTheme: 1,
  customThemes: 1,
  activeCustomThemeId: 1,
  activePluginThemeId: 1,
  darkModeTheme: 6,
  accentColor: 1,
  defaultProvider: 5,
  surfaceSkillsEnabled: 1,
  onboardingProfile: 1,
  customCss: 1,
  customCssEnabled: 1,
  importedVscodeThemes: 1,
  density: 1,
  radius: 1,
  motion: 1,
  messageDisplay: 1,
  typographyExt: 1,
  a11y: 1,
  autoMode: 1,
  customCssScope: 4,
  stylePack: 1,
  seasonalEffects: 5,
  mobileComputerUseEnabled: 1,
} as const satisfies Record<SharedSettingsKey, SyncedSince>

export const SYNCED_SETTINGS_KEYS: ReadonlySet<string> = new Set(Object.keys(SETTINGS_SINCE))

/**
 * Shared settings keys merged by property (protocol §7.2, §9): each changed
 * property travels in its own field `value.<property>`, so two devices that
 * change different properties at once both keep their change. Only for a key
 * whose value is an object of independent preferences that never hold `null`;
 * properties that must change together stay a key merged as a whole. Part of
 * the sync schema: adding or removing a key raises {@link SYNC_SCHEMA_VERSION}.
 *
 * - `profile`: name, bio, pronouns, status, avatar and time zone are edited
 *   one at a time; `updatedAt` follows the latest edit.
 */
export const SETTINGS_MERGED_BY_PROPERTY: ReadonlySet<string> = new Set([
  "profile",
] satisfies (keyof AppSettings)[])

const SETTINGS_FIELDS: Readonly<Record<string, FieldPolicy>> = {
  ...Object.fromEntries(Object.keys(SETTINGS_SYNC).map((key) => [key, "local" as const])),
  ...SETTINGS_SINCE,
}

/** The row filter of tables whose every row syncs (callers may skip reading rows). */
export const syncsEveryRow = () => true
const always = syncsEveryRow

export const TABLE_POLICIES: Readonly<Record<SyncedTableName, TablePolicy>> = {
  sessions: {
    table: "sessions",
    cls: "content",
    fields: SESSION_FIELDS,
    syncsRow: always,
    excludes: null,
    diff: true,
  },
  messages: {
    table: "messages",
    cls: "content",
    fields: MESSAGE_FIELDS,
    syncsRow: always,
    excludes: null,
    diff: false,
  },
  characters: {
    table: "characters",
    cls: "content",
    fields: CHARACTER_FIELDS,
    // Every device seeds its own built-ins.
    syncsRow: (row) => row.isBuiltIn !== true,
    excludes: "built-in",
    diff: true,
  },
  skills: {
    table: "skills",
    cls: "content",
    fields: SKILL_FIELDS,
    syncsRow: (row) => row.isBuiltIn !== true && row.source !== "builtin",
    excludes: "built-in",
    diff: true,
  },
  memories: {
    table: "memories",
    cls: "content",
    fields: MEMORY_FIELDS,
    syncsRow: always,
    excludes: null,
    diff: true,
  },
  projects: {
    table: "projects",
    cls: "content",
    fields: PROJECT_FIELDS,
    syncsRow: always,
    excludes: null,
    diff: true,
  },
  sessionFolders: {
    table: "sessionFolders",
    cls: "content",
    fields: SESSION_FOLDER_FIELDS,
    syncsRow: always,
    excludes: null,
    diff: true,
  },
  promptPresets: {
    table: "promptPresets",
    cls: "content",
    fields: PROMPT_PRESET_FIELDS,
    // Every device seeds its own built-in presets.
    syncsRow: (row) => row.isBuiltIn !== true,
    excludes: "built-in",
    diff: true,
  },
  promptOverrides: {
    table: "promptOverrides",
    cls: "content",
    fields: PROMPT_OVERRIDE_FIELDS,
    syncsRow: always,
    excludes: null,
    diff: true,
  },
  chatTemplates: {
    table: "chatTemplates",
    cls: "content",
    fields: CHAT_TEMPLATE_FIELDS,
    syncsRow: always,
    excludes: null,
    diff: true,
  },
  settings: {
    table: "settings",
    cls: "settings",
    fields: SETTINGS_FIELDS,
    syncsRow: always,
    excludes: null,
    diff: true,
  },
}

export const SYNCED_TABLES = Object.keys(TABLE_POLICIES) as SyncedTableName[]

export function isSyncedTable(name: string): name is SyncedTableName {
  return Object.hasOwn(TABLE_POLICIES, name)
}

/** The fields of `policy` that sync, in a stable order. */
export function syncedFields(policy: TablePolicy): string[] {
  return Object.keys(policy.fields)
    .filter((name) => typeof policy.fields[name] === "number")
    .sort()
}

/** The first schema a synced field or settings key is read in; the current one if unknown here. */
function sinceOf(table: SyncedTableName, name: string): number {
  const policy = TABLE_POLICIES[table].fields[name]
  return typeof policy === "number" ? policy : SYNC_SCHEMA_VERSION
}

/** The lowest schema that syncs `table` at all: what a delete needs. */
export function tableSchemaVersion(table: SyncedTableName): number {
  return Math.min(...syncedFields(TABLE_POLICIES[table]).map((name) => sinceOf(table, name)))
}

/**
 * The lowest schema whose builds read a row in full (protocol §9), which is
 * what its ops carry. `fields` are all those the row has a clock for, not only
 * the ones an op sends: a build that parked the op that created the row would
 * otherwise make a partial row out of the next one. A field this build does
 * not know came from a newer one, whose version it cannot name: the current.
 */
export function rowSchemaVersion(
  table: SyncedTableName,
  rowId: string,
  fields: Iterable<string>
): number {
  // A settings row is one key: the key decides, not its `value` fields.
  if (table === "settings") return sinceOf(table, rowId)
  let version = tableSchemaVersion(table)
  for (const name of fields) version = Math.max(version, sinceOf(table, name))
  return version
}

/** The fields of `policy` that stay on the device that wrote them, in a stable order. */
export function localFields(policy: TablePolicy): string[] {
  return Object.keys(policy.fields)
    .filter((name) => policy.fields[name] === "local")
    .sort()
}

/** One synced table as the account page describes it (G11: never hand-written). */
export interface SyncedTableDescription {
  table: SyncedTableName
  cls: TablePolicy["cls"]
  /** Fields (settings keys for `settings`) that sync. */
  synced: string[]
  /** Fields (settings keys) that stay on each device. */
  local: string[]
  /** Rows kept on each device whatever their fields. */
  excludes: RowExclusion | null
}

/** What account sync carries, table by table, straight from `TABLE_POLICIES`. */
export function describeSyncedTables(): SyncedTableDescription[] {
  return SYNCED_TABLES.map((table) => {
    const policy = TABLE_POLICIES[table]
    return {
      table,
      cls: policy.cls,
      synced: syncedFields(policy),
      local: localFields(policy),
      excludes: policy.excludes,
    }
  })
}

/** The singleton row's primary key (`lib/db/settings.ts`). */
export const SETTINGS_ROW_ID = "singleton"
