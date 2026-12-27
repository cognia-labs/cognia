/**
 * What account sync replicates, field by field (ADR-0215 §7, phase 3).
 *
 * Every field of every synced row type is classified here, and the maps are
 * typed against the row types: a field added to `ChatSession`, `StoredMessage`,
 * `Character`, `Skill` or `Memory` fails the typecheck until someone decides
 * whether it syncs. `local` fields stay on the device that wrote them:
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
import type { ChatTemplateRow } from "@/lib/db/chat-templates"
import type { PromptOverrideBindingRow } from "@/lib/db/prompt-overrides"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { Memory } from "@cognia/plugin-contract/types/memory/memory"

import type { SyncedTableName } from "./types"

/** `key`: the row id, carried as the op's `id`, never as a field. */
export type FieldPolicy = "sync" | "local" | "key"

/**
 * The sync schema version (protocol §9): raise it when a synced field is
 * added or starts syncing, or a settings key changes how it merges. An op
 * from a higher version is parked until this build is updated, so an older
 * build never drops what it cannot read.
 *
 * 2: session creator provenance.
 * 3: settings keys merged by property ({@link SETTINGS_MERGED_BY_PROPERTY}).
 * 4: GA 11-table organizational expansion (`projects`, `sessionFolders`,
 *    `promptPresets`, `promptOverrides`, `chatTemplates`) and unlocked
 *    `projectId` / `folderId` / `activePresetId` foreign keys + project memories.
 * 5: a preset's `providerId`.
 */
export const SYNC_SCHEMA_VERSION = 5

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
  title: "sync",
  titleAuto: "sync",
  kind: "sync",
  visibility: "sync",
  origin: "sync",
  // Provenance is portable; the marker grants no ownership of plugin turns.
  programmaticCreator: "sync",
  characterId: "sync",
  disabledSkillIds: "sync",
  trialSkillId: "sync",
  memoryUse: "sync",
  memoryLearn: "sync",
  messageDisplayOverride: "sync",
  executionPolicy: "sync",
  // Reading provider ids and corpus bindings belong to this device's runtime.
  knowledgeReading: "local",
  permissionMode: "sync",
  pinned: "sync",
  manualOrder: "sync",
  manualOrderSection: "sync",
  lastMessagePreview: "sync",
  lastMessageAt: "sync",
  model: "sync",
  providerOverride: "sync",
  // A member partition's Host-bundled runtime; meaningless on another device.
  agentRuntimeId: "local",
  systemPrompt: "sync",
  scratchpad: "sync",
  roomSettings: "sync",
  activeBranchByGroup: "sync",
  parentSessionId: "sync",
  crossSessionInboundPolicy: "sync",
  branchedFromMessageId: "sync",
  branchKind: "sync",
  branchSeed: "sync",
  bareMode: "sync",
  debugMode: "sync",
  briefMode: "sync",
  outputStyle: "sync",
  customOutputStyle: "sync",
  compactionOverride: "sync",
  maxThinkingTokens: "sync",
  effort: "sync",
  thinkingLevel: "sync",
  toolFilter: "sync",
  archivedAt: "sync",
  createdAt: "sync",
  updatedAt: "sync",
  // Organizational foreign keys unlocked in schema v4 (`projects`, `sessionFolders`, `promptPresets`).
  projectId: "sync",
  issueId: "local",
  teamId: "local",
  squadId: "local",
  folderId: "sync",
  activePresetId: "sync",
  accountId: "local",
  // Unattended turn ownership names this host's plugin or Bot installation.
  agentTurnOwner: "local",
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
  engineMode: "sync",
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
} as const satisfies Record<keyof ChatSession, FieldPolicy>

const MESSAGE_FIELDS = {
  id: "key",
  sessionId: "sync",
  turnKey: "sync",
  role: "sync",
  parts: "sync",
  senderId: "sync",
  senderKind: "sync",
  metadata: "sync",
  createdAt: "sync",
  workingSetSnapshot: "local",
  projectId: "sync",
  collaboration: "local",
  platformMessageId: "local",
  platformConversationKey: "local",
} as const satisfies Record<keyof StoredMessage, FieldPolicy>

const CHARACTER_FIELDS = {
  id: "key",
  name: "sync",
  description: "sync",
  avatarColor: "sync",
  avatarEmoji: "sync",
  systemPrompt: "sync",
  modelRouting: "sync",
  executionPolicy: "sync",
  memoryPolicy: "sync",
  model: "sync",
  providerId: "sync",
  permissionMode: "sync",
  allowedTools: "sync",
  disallowedTools: "sync",
  skillIds: "sync",
  maxThinkingTokens: "sync",
  bareMode: "sync",
  debugMode: "sync",
  briefMode: "sync",
  outputStyle: "sync",
  customOutputStyle: "sync",
  compactionOverride: "sync",
  instructionsOverride: "sync",
  disablePluginTools: "sync",
  toolFilter: "sync",
  toolSearchRuntimeOverride: "sync",
  variant: "sync",
  // ADR-0237 harness sections: profile text and declarative rules, like the prompt.
  harness: "sync",
  a2uiEnabled: "sync",
  a2uiCatalogId: "sync",
  enableComputerUse: "sync",
  enableBrowserTools: "sync",
  enableOcr: "sync",
  enableBuiltInSkills: "sync",
  sourcePluginId: "sync",
  sourcePackId: "sync",
  clonedFromPackCharacterId: "sync",
  packVersionAtClone: "sync",
  pristineSnapshot: "sync",
  persona: "sync",
  voiceProfile: "sync",
  availableOnPlatforms: "sync",
  isBuiltIn: "sync",
  createdAt: "sync",
  updatedAt: "sync",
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
  slug: "sync",
  name: "sync",
  description: "sync",
  compatibility: "sync",
  metadata: "sync",
  invocationPolicy: "sync",
  context: "sync",
  agent: "sync",
  frontmatterExtensions: "sync",
  codexOpenAiYaml: "sync",
  content: "sync",
  allowedTools: "sync",
  tags: "sync",
  isBuiltIn: "sync",
  source: "sync",
  status: "sync",
  category: "sync",
  version: "sync",
  author: "sync",
  license: "sync",
  canonicalId: "sync",
  marketplaceSkillId: "sync",
  marketplaceHash: "sync",
  kind: "sync",
  createdAt: "sync",
  updatedAt: "sync",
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
  scope: "sync",
  characterId: "sync",
  agentId: "sync",
  branch: "sync",
  pathPattern: "sync",
  type: "sync",
  text: "sync",
  key: "sync",
  tags: "sync",
  importance: "sync",
  createdAt: "sync",
  updatedAt: "sync",
  version: "sync",
  status: "sync",
  invalidatedAt: "sync",
  supersededById: "sync",
  pinned: "sync",
  provenance: "sync",
  sourceSessionId: "sync",
  sourceMessageId: "sync",
  sourceChannel: "sync",
  sourcePluginId: "sync",
  evidenceState: "sync",
  reviewStatus: "sync",
  conflictWithIds: "sync",
  contaminationState: "sync",
  sensitivity: "sync",
  confidence: "sync",
  expiresAt: "sync",
  staleness: "sync",
  trustState: "sync",
  sourceRevision: "sync",
  evidenceHash: "sync",
  extractor: "sync",
  retrievalFeedback: "sync",
  scopeRationale: "sync",
  projectMemoryKind: "sync",
  observedAt: "sync",
  validatedAt: "sync",
  revisionOf: "sync",
  revisionReason: "sync",
  revisedAt: "sync",
  compactedAt: "sync",
  beliefInputs: "sync",
  projectId: "sync",
  // Each device keeps (and rebuilds) its own vector index and access stats.
  vectorDocId: "local",
  // Certifies THIS device's vector index; another device must re-embed.
  vectorTextHash: "local",
  lastAccessedAt: "local",
  accessCount: "local",
} as const satisfies Record<keyof Memory, FieldPolicy>

const PROJECT_FIELDS = {
  id: "key",
  name: "sync",
  pinned: "sync",
  defaultCharacterId: "sync",
  description: "sync",
  customInstructions: "sync",
  tags: "sync",
  isArchived: "sync",
  createdAt: "sync",
  updatedAt: "sync",
  metadata: "sync",
  knowledgeSettings: "sync",
  capabilityOverlay: "sync",
  repository: "sync",
  coordinator: "sync",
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
  projectId: "sync",
  name: "sync",
  order: "sync",
  createdAt: "sync",
  updatedAt: "sync",
} as const satisfies Record<keyof SessionFolder, FieldPolicy>

const PROMPT_PRESET_FIELDS = {
  id: "key",
  name: "sync",
  content: "sync",
  createdAt: "sync",
  updatedAt: "sync",
  description: "sync",
  icon: "sync",
  color: "sync",
  category: "sync",
  model: "sync",
  providerId: "sync",
  permissionMode: "sync",
  effort: "sync",
  allowedTools: "sync",
  disallowedTools: "sync",
  skillIds: "sync",
  agentModeId: "sync",
  isDefault: "sync",
  isFavorite: "sync",
  isBuiltIn: "sync",
  sortOrder: "sync",
  // Device-local MCP server ids, filesystem path, and usage stats.
  mcpServerIds: "local",
  workingDir: "local",
  usageCount: "local",
  lastUsedAt: "local",
} as const satisfies Record<keyof SystemPromptPreset, FieldPolicy>

const PROMPT_OVERRIDE_FIELDS = {
  id: "key",
  promptId: "sync",
  scope: "sync",
  targetId: "sync",
  activeRevisionId: "sync",
  draftRevisionId: "sync",
  rev: "sync",
  createdAt: "sync",
  updatedAt: "sync",
} as const satisfies Record<keyof PromptOverrideBindingRow, FieldPolicy>

const CHAT_TEMPLATE_FIELDS = {
  id: "key",
  name: "sync",
  description: "sync",
  body: "sync",
  params: "sync",
  launchSpec: "sync",
  revision: "sync",
  lastParams: "sync",
  createdAt: "sync",
  updatedAt: "sync",
  usageCount: "local",
  lastUsedAt: "local",
} as const satisfies Record<keyof ChatTemplateRow, FieldPolicy>

/** The settings keys that sync: those `SETTINGS_SYNC` classifies `shared`. */
export const SYNCED_SETTINGS_KEYS: ReadonlySet<string> = new Set(
  Object.entries(SETTINGS_SYNC)
    .filter(([, entry]) => entry.category === "shared")
    .map(([key]) => key)
)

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

const SETTINGS_FIELDS: Readonly<Record<string, FieldPolicy>> = Object.fromEntries(
  Object.keys(SETTINGS_SYNC).map((key) => [key, SYNCED_SETTINGS_KEYS.has(key) ? "sync" : "local"])
) satisfies Partial<Record<keyof AppSettings, FieldPolicy>>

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
    // Projects sync as of schema v4, unlocking project-scoped memories across devices.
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
    .filter((name) => policy.fields[name] === "sync")
    .sort()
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
