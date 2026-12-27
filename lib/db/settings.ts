import { isCliHost, isHeadlessHost } from "@/lib/platform/detect"
import type { AppSettings, BuiltinToolsConfig } from "@cognia/agent-config-types"
import {
  DEFAULT_BIOMETRIC_GUARD,
  DEFAULT_BUILTIN_TOOLS,
  DEFAULT_LIVE_VOICE_SETTINGS,
  DEFAULT_UPDATE_SETTINGS,
  DEFAULT_USER_PROFILE,
  DEFAULT_VIDEO_GENERATION_SETTINGS,
} from "@cognia/agent-config-types"
import { DEFAULT_TTS_SETTINGS, normalizeTTSProvider } from "@cognia/tts/types"
import {
  DEFAULT_SEARCH_PROVIDER_HEALTH_SETTINGS,
  DEFAULT_SEARCH_PROVIDER_SETTINGS,
  DEFAULT_SOURCE_VERIFICATION_SETTINGS,
  SEARCH_PROVIDERS,
  createDefaultSearchUsageStats,
  normalizeSearchProviderHealthSettings,
  type SearchProviderSettings,
  type SearchProviderType,
} from "@cognia/web-search/types"
import { normalizeCustomSearchSource, SEARCH_SOURCES } from "@cognia/web-search/search-constants"
import {
  DEFAULT_APPEARANCE_SLICE,
  DEFAULT_BACKGROUND_SETTINGS,
} from "@cognia/plugin-contract/types/appearance/index"
import { DEFAULT_RUN_STATUS_BAR } from "@/lib/chat/run-bar-defaults"
import { DEFAULT_NETWORK_PROXY_SETTINGS } from "@/types/network/proxy"
import { DEFAULT_OCR_SETTINGS, type UserOcrSettings } from "@cognia/plugin-contract/types/ocr/index"
import { DEFAULT_GIT_SETTINGS } from "@cognia/plugin-contract/types/git/index"
import {
  DEFAULT_SIDEBAR_LAYOUT,
  DEFAULT_SIDEBAR_SIDE,
} from "@cognia/plugin-contract/types/shell/sidebar"
import { DEFAULT_EVAL_SETTINGS } from "@cognia/eval-core/domain/settings"
import { DEFAULT_AUTO_ROUTING, type AutoRoutingSettings } from "@cognia/provider-types/auto-router"
import { DEFAULT_ROUTING_CONFIG } from "@cognia/provider-types/model-mapping"
import { DEFAULT_PROVIDER_DIAGNOSTICS_PREFERENCES } from "@cognia/provider-types"
import { holdAccountSwitchUntil } from "@/lib/accounts/pending-write-flush"
import { withNamedLock } from "@/lib/locks/named-lock"
import { captureDatabaseScope, getDb, withDbReopenRetry } from "./schema"
import { mergeConcurrentSettingsRow } from "./settings-merge"
import {
  isEmptySecretSet,
  joinSettingsSecrets,
  overlaySecretSets,
  secretSetsEqual,
  splitSettingsSecrets,
  type SettingsSecretSet,
} from "@/lib/settings/provider-secret-split"
import {
  PROVIDER_SECRETS_REF_FIELD,
  ProviderSecretStoreUnavailableError,
  commitStagedProviderSecrets,
  deleteProviderSecrets,
  discardStagedProviderSecrets,
  releaseAdoptedProviderSecrets,
  resolveProviderSecrets,
  stageProviderSecrets,
  type ProviderSecretResolution,
  type ProviderSecretsRef,
} from "@/lib/settings/provider-secret-store"
import { resolveLocalePreference } from "@/lib/i18n/locale-preference"
import { freshInstallWebReader, normalizeWebReaderSettings } from "@/lib/web/reader/reader-settings"

const SINGLETON_ID = "singleton" as const

/**
 * Canonical default settings. Exported so settings-profile reset/export can
 * diff against and restore them without re-deriving the shape.
 */
export const DEFAULTS: AppSettings = {
  id: SINGLETON_ID,
  settingsIconStyle: "anime",
  defaultModel: undefined,
  defaultProvider: undefined,
  externalAgentModelDefaults: undefined,
  defaultSystemPrompt: undefined,
  defaultWorkingDir: undefined,
  activeProjectId: undefined,
  permissionMode: "default",
  alwaysAllowTools: [],
  // Canvas-executed code is confined by default (ADR-0028); independently
  // overridable from Settings → Sandbox (does not affect chat-tool sandboxing).
  canvasCodeSandboxEnabled: true,
  builtinTools: { ...DEFAULT_BUILTIN_TOOLS },
  routingFallbackEnabled: true,
  autoRouting: { ...DEFAULT_AUTO_ROUTING },
  // Cache-friendly prompt assembly is on by default: volatile per-turn sections
  // (twin RAG, style few-shot, memory recall) are routed to the appended tail so
  // the stable system prefix stays byte-identical across turns and provider
  // prompt caches (Anthropic cache_control, DeepSeek/OpenAI auto-cache) keep
  // hitting. Explicit `false` opts out (mirrors routingFallbackEnabled).
  cacheOptimizationEnabled: true,
  apiKey: undefined,
  apiBaseUrl: undefined,
  activeProviderId: undefined,
  ccswitchSync: {
    enabled: true,
    watchDb: true,
    defaultPropagation: [],
  },
  customLimitsSources: [],
  providerDiagnostics: { ...DEFAULT_PROVIDER_DIAGNOSTICS_PREFERENCES },
  limitsQueryEnabledAccounts: [],
  lastUpdateCheckAt: undefined,
  updates: { ...DEFAULT_UPDATE_SETTINGS },
  // Multi-provider live voice — off until the user configures a deployment.
  liveVoice: { ...DEFAULT_LIVE_VOICE_SETTINGS },
  // Chat video generation (ADR-0205). The agent tool is offered only once a
  // video provider is configured, so "on" here costs nothing until then.
  videoGeneration: { ...DEFAULT_VIDEO_GENERATION_SETTINGS },
  browserCookieImportEnabled: false,
  // ADR-0062 live sync is opt-in: the watcher walks the user's agent history
  // trees, so it never starts without an explicit switch.
  sessionImportWatch: { enabled: false },
  remoteBrowserEnabled: false,
  browserDefaultBackend: "auto",
  cliBridge: { autoSync: false },
  webTools: { enabled: true },
  webReader: freshInstallWebReader(),
  // Fresh installs have no progress at all, which is what makes
  // `OnboardingGate` route them into the flow.
  onboardingProgress: undefined,
  onboardingProfile: undefined,
  theme: "system",
  fontScale: "md",
  language: "en",
  languageMode: "system",
  reduceMotion: false,
  workflowEditorPerformanceTier: undefined,
  evalSettings: { ...DEFAULT_EVAL_SETTINGS },
  telemetryEnabled: false,
  behaviorTelemetry: {
    enabled: false,
    destinations: { local: true, remote: false },
    categories: {
      chat: true,
      workflow: true,
      connector: true,
      agentTeam: true,
      app: true,
      system: true,
    },
    sampleRate: 1,
    retentionDays: 30,
    maxStoredEvents: 10_000,
  },
  storageRetention: { traceRetentionDays: 30 },
  // Unset on purpose: dictation follows the app language until the user picks
  // one (`resolveSttLanguage` in @cognia/tts/speech). A fixed "en-US" here was
  // merged into every saved row and transcribed a zh-CN user's speech as English.
  sttLanguage: undefined,
  dictation: undefined,
  selectedMicId: undefined,
  pinnedWorkflowIds: [],
  pinnedMeRowIds: [],
  sidebarLayout: DEFAULT_SIDEBAR_LAYOUT,
  // A scalar, so `{ ...DEFAULTS, ...row }` in `getSettings` already seeds it
  // for rows saved before the rail could move — no entry needed alongside the
  // nested-object merges below.
  sidebarSide: DEFAULT_SIDEBAR_SIDE,
  lastInboxViewedAt: 0,
  // TTS defaults (mirror types/media/tts.ts → DEFAULT_TTS_SETTINGS).
  ttsProvider: DEFAULT_TTS_SETTINGS.ttsProvider,
  systemVoice: DEFAULT_TTS_SETTINGS.systemVoice,
  openaiVoice: DEFAULT_TTS_SETTINGS.openaiVoice,
  openaiModel: DEFAULT_TTS_SETTINGS.openaiModel,
  openaiSpeed: DEFAULT_TTS_SETTINGS.openaiSpeed,
  openaiInstructions: DEFAULT_TTS_SETTINGS.openaiInstructions,
  openaiResponseFormat: DEFAULT_TTS_SETTINGS.openaiResponseFormat,
  localOpenaiBaseUrl: DEFAULT_TTS_SETTINGS.localOpenaiBaseUrl,
  localOpenaiModel: DEFAULT_TTS_SETTINGS.localOpenaiModel,
  localOpenaiVoice: DEFAULT_TTS_SETTINGS.localOpenaiVoice,
  localOpenaiSpeed: DEFAULT_TTS_SETTINGS.localOpenaiSpeed,
  localOpenaiResponseFormat: DEFAULT_TTS_SETTINGS.localOpenaiResponseFormat,
  localOpenaiTimeoutMs: DEFAULT_TTS_SETTINGS.localOpenaiTimeoutMs,
  geminiVoice: DEFAULT_TTS_SETTINGS.geminiVoice,
  geminiModel: DEFAULT_TTS_SETTINGS.geminiModel,
  edgeVoice: DEFAULT_TTS_SETTINGS.edgeVoice,
  edgeRate: DEFAULT_TTS_SETTINGS.edgeRate,
  edgePitch: DEFAULT_TTS_SETTINGS.edgePitch,
  elevenlabsVoice: DEFAULT_TTS_SETTINGS.elevenlabsVoice,
  elevenlabsModel: DEFAULT_TTS_SETTINGS.elevenlabsModel,
  elevenlabsStability: DEFAULT_TTS_SETTINGS.elevenlabsStability,
  elevenlabsSimilarityBoost: DEFAULT_TTS_SETTINGS.elevenlabsSimilarityBoost,
  lmntVoice: DEFAULT_TTS_SETTINGS.lmntVoice,
  lmntSpeed: DEFAULT_TTS_SETTINGS.lmntSpeed,
  humeVoice: DEFAULT_TTS_SETTINGS.humeVoice,
  cartesiaVoice: DEFAULT_TTS_SETTINGS.cartesiaVoice,
  cartesiaModel: DEFAULT_TTS_SETTINGS.cartesiaModel,
  cartesiaLanguage: DEFAULT_TTS_SETTINGS.cartesiaLanguage,
  cartesiaSpeed: DEFAULT_TTS_SETTINGS.cartesiaSpeed,
  cartesiaEmotion: DEFAULT_TTS_SETTINGS.cartesiaEmotion,
  deepgramVoice: DEFAULT_TTS_SETTINGS.deepgramVoice,
  xiaomiVoice: DEFAULT_TTS_SETTINGS.xiaomiVoice,
  xiaomiModel: DEFAULT_TTS_SETTINGS.xiaomiModel,
  xiaomiStyle: DEFAULT_TTS_SETTINGS.xiaomiStyle,
  xiaomiDialect: DEFAULT_TTS_SETTINGS.xiaomiDialect,
  mistralVoiceId: DEFAULT_TTS_SETTINGS.mistralVoiceId,
  mistralModel: DEFAULT_TTS_SETTINGS.mistralModel,
  mistralResponseFormat: DEFAULT_TTS_SETTINGS.mistralResponseFormat,
  realtimeVoice: DEFAULT_TTS_SETTINGS.realtimeVoice,
  realtimeModel: DEFAULT_TTS_SETTINGS.realtimeModel,
  realtimeInstructions: DEFAULT_TTS_SETTINGS.realtimeInstructions,
  ttsEnabled: DEFAULT_TTS_SETTINGS.ttsEnabled,
  ttsRate: DEFAULT_TTS_SETTINGS.ttsRate,
  ttsPitch: DEFAULT_TTS_SETTINGS.ttsPitch,
  ttsVolume: DEFAULT_TTS_SETTINGS.ttsVolume,
  ttsAutoPlay: DEFAULT_TTS_SETTINGS.ttsAutoPlay,
  ttsCacheEnabled: DEFAULT_TTS_SETTINGS.ttsCacheEnabled,
  ttsStreamingEnabled: DEFAULT_TTS_SETTINGS.ttsStreamingEnabled,
  ttsFallbackEnabled: DEFAULT_TTS_SETTINGS.ttsFallbackEnabled,

  // Web search defaults — providers are all installed-but-disabled until the
  // user enters an API key.
  searchEnabled: false,
  searchMaxResults: 5,
  searchFallbackEnabled: true,
  searchMaxRetries: 2,
  defaultSearchProvider: "tavily",
  searchProviders: { ...DEFAULT_SEARCH_PROVIDER_SETTINGS },
  defaultSearchType: "general",
  defaultSearchDepth: "basic",
  defaultSearchRecency: "any",
  defaultSearchCountry: "",
  defaultSearchLanguage: "",
  defaultIncludeDomains: [],
  defaultExcludeDomains: [],
  defaultIncludeAnswer: true,
  defaultIncludeRawContent: false,
  searchCacheEnabled: true,
  searchCacheTTL: 10 * 60 * 1000,
  searchCacheMaxEntries: 500,
  searchProviderHealth: { ...DEFAULT_SEARCH_PROVIDER_HEALTH_SETTINGS },
  searchSafeSearchEnabled: true,
  searchSafeSearchLevel: "moderate",
  sourceVerificationSettings: { ...DEFAULT_SOURCE_VERIFICATION_SETTINGS },
  searchUsageStats: createDefaultSearchUsageStats(),
  customSearchSources: [],
  defaultSearchSources: [],

  // Appearance defaults come from `DEFAULT_APPEARANCE_SLICE`, spread below.
  // `background` / `wallpapers` / `customCss` / `customCssEnabled` /
  // `importedVscodeThemes` were also listed here, ahead of that spread, so the
  // slice overwrote all five — identical values, but two places to keep in step
  // and only one of them load-bearing.

  // Network proxy defaults — disabled until the user configures one.
  networkProxy: { ...DEFAULT_NETWORK_PROXY_SETTINGS },

  // Biometric guard policy — Wave 1.5. Sign-out is on by default
  // (matches the existing pair-onboarding behavior); export and reveal
  // are off until the user opts in via Settings → 应用安全.
  biometricRequiredFor: { ...DEFAULT_BIOMETRIC_GUARD },

  // Idle auto-lock is opt-in (Never). It only ever applies to a profile that
  // asks for its password at launch, and an unasked-for lock in the middle of
  // work is the friction ADR-0054's device unlock exists to remove. Rows that
  // already persisted a value keep it: `save()` writes the whole merged row,
  // so a stored 30 cannot be told apart from a deliberate choice. Active local
  // turns pause the timer when it is on.
  accountAutoLockMinutes: 0,

  // OCR subsystem preferences. Driven by the settings page at
  // `components/settings/ocr/*`. Mirrors `lib/ocr/types.ts:DEFAULT_OCR_SETTINGS`.
  ocrSettings: { ...DEFAULT_OCR_SETTINGS },

  // Source Control preferences (AI commit message generation, …).
  gitSettings: { ...DEFAULT_GIT_SETTINGS },

  // Local user profile — empty by default; identity falls back to the
  // credential-derived name/avatar (see `lib/profile/use-user-profile.ts`).
  profile: { ...DEFAULT_USER_PROFILE },

  // Conversation title auto-generation — on by default (the instant
  // first-message truncation always runs; this gates the LLM upgrade).
  conversationTitle: { enabled: true },
  // Right-edge timeline minimap — feature on, collapsed by default, label
  // summaries off (they cost one model call per turn).
  conversationTimeline: { enabled: true, expanded: false, labelSummary: { enabled: false } },
  // Conversation sidebar (ChannelList) — comfortable density, no preview line,
  // workspace grouping (the axis conversations are already stamped with), date
  // headings inside the expanded sidebar's team groups, unread badges on,
  // title-only search (content search is opt-in).
  // Every field the sidebar reads is named here, including the five that used
  // to rely on a `??` fallback in the component. `changed-settings` and
  // `profile-transfer` diff against DEFAULTS, so an omitted key read as
  // "changed by the user" the moment the sidebar merged its own fallback in.
  conversationSidebar: {
    density: "comfortable",
    showPreview: false,
    showCustomIcons: true,
    showTimestamps: true,
    groupBy: "team",
    teamDateHeadings: true,
    sortBy: "recent",
    showUnreadBadges: true,
    searchScope: "title",
    metadata: ["agent", "model"],
    titleMotion: "hover",
    filterPresets: [],
  },
  // Auto-archive is off until the user picks a period (ADR-0213). Named here
  // so `changed-settings` and the section reset see the key, not an absence.
  conversationArchive: { autoArchiveAfterDays: null },
  // Token-level streaming for interactive chat — on by default.
  streamPartialMessages: true,
  // Appearance slice (ADR-0029 / ADR-0114 / ADR-0127). `DEFAULT_APPEARANCE_SLICE`
  // is the single default source for the appearance-owned keys; spreading it
  // here is what makes them canonical `DEFAULTS` keys, so per-section reset,
  // the changed-settings review, and profile transfer all see them.
  //
  // `agentFlowMode` is deliberately NOT defaulted: it is the legacy read-only
  // fallback for `messageDisplay` (`resolveMessageDisplayOptions`), and a
  // non-undefined default would override every preset's own agent-flow value.
  ...omitAgentFlowMode(DEFAULT_APPEARANCE_SLICE),
  // Run status bar metrics + composer behavior/assistance (Conversation section)
  // — defaulted here so they are claimable by `SECTION_OWNED_KEYS`.
  runStatusBar: { ...DEFAULT_RUN_STATUS_BAR },
  composerBehavior: {},
  composerAssistance: {},
  decisions: {},
}

function omitAgentFlowMode(
  slice: typeof DEFAULT_APPEARANCE_SLICE
): Omit<typeof DEFAULT_APPEARANCE_SLICE, "agentFlowMode"> {
  const { agentFlowMode: _legacy, ...rest } = slice
  return rest
}

type SettingsScope = { db: ReturnType<typeof getDb>; assertActive(): void }

/** The persisted row: `AppSettings` without credentials, plus the blob pointer. */
type PersistedSettingsRow = AppSettings & { [PROVIDER_SECRETS_REF_FIELD]?: ProviderSecretsRef }

/** How the credentials of the row just read were found (ADR-0256). */
interface ProviderSecretState {
  dbName: string
  ref: ProviderSecretsRef | undefined
  resolution: ProviderSecretResolution
}

function hasCopiedProviderSecretsToAdopt(state: ProviderSecretState): boolean {
  return state.resolution.status === "ok" && state.resolution.adoptFrom !== undefined
}

/**
 * Join the credentials kept in the secret store back into the persisted row.
 * Credential fields found in the row itself are not part of the persisted
 * shape and are dropped.
 */
async function hydrateProviderSecrets(
  dbName: string,
  persisted: PersistedSettingsRow,
  scope: SettingsScope | undefined
): Promise<{ row: AppSettings; state: ProviderSecretState }> {
  const { [PROVIDER_SECRETS_REF_FIELD]: ref, ...withoutRef } = persisted
  const { publicRow } = splitSettingsSecrets(withoutRef as AppSettings)
  const resolution = await resolveProviderSecrets(dbName, ref)
  const stored = resolution.status === "ok" ? resolution.blob?.secrets : undefined
  const row = joinSettingsSecrets(publicRow, stored)
  const state: ProviderSecretState = { dbName, ref, resolution }
  if (hasCopiedProviderSecretsToAdopt(state)) scheduleCopiedProviderSecretAdoption(dbName, scope)
  return { row, state }
}

/** Databases with an adoption queued in this process. */
const scheduledSecretAdoptions = new Set<string>()

function scheduleCopiedProviderSecretAdoption(
  dbName: string,
  scope: SettingsScope | undefined
): void {
  if (scheduledSecretAdoptions.has(dbName)) return
  scheduledSecretAdoptions.add(dbName)
  void adoptCopiedProviderSecrets(scope)
    .catch(() => {
      // Retried by the next read that still resolves a copied blob.
    })
    .finally(() => scheduledSecretAdoptions.delete(dbName))
}

/**
 * Adopt a blob a database migration copied the row away from (ADR-0256 §3).
 * A no-op (no write, no `updatedAt` bump) when there is nothing to adopt.
 * Resolves `true` when it wrote.
 */
export async function adoptCopiedProviderSecrets(scope?: SettingsScope): Promise<boolean> {
  let wrote = false
  await saveSettings(() => ({}), {
    mirrorToHost: false,
    scope,
    onlyForCopiedProviderSecrets: () => {
      wrote = true
    },
  })
  return wrote
}

/**
 * The secret store holds one entry per database and replaces it as a whole: two
 * writers between staging and committing would each drop the other's keys.
 */
function withProviderSecretsLock<T>(dbName: string, task: () => Promise<T>): Promise<T> {
  return withNamedLock(`cognia:provider-secrets:${dbName}`, task, {
    allowInProcess: true,
    waitMs: 30_000,
  })
}

/**
 * Restore (ADR-0256 §6): run `restore` with a backup's credentials, merged over
 * this database's, staged under the pointer it is given for the row it writes.
 * They become the live ones once `restore` has committed and are dropped when it
 * fails. An edit of a key waits meanwhile. Throws
 * {@link ProviderSecretStoreUnavailableError} when the store refuses them.
 */
export async function withRestoredProviderSecrets<T>(
  incoming: SettingsSecretSet,
  { db, assertActive }: SettingsScope,
  restore: (ref: ProviderSecretsRef) => Promise<T>
): Promise<T> {
  return withProviderSecretsLock(db.name, async () => {
    assertActive()
    const persisted = (await db.settings.get(SINGLETON_ID)) as PersistedSettingsRow | undefined
    const row = persisted?.[PROVIDER_SECRETS_REF_FIELD]
    const resolution = await resolveProviderSecrets(db.name, row)
    if (resolution.status === "unavailable") {
      throw new ProviderSecretStoreUnavailableError(resolution.error)
    }
    assertActive()
    const ref = await stageProviderSecrets(
      db.name,
      overlaySecretSets(resolution.blob?.secrets, incoming),
      row
    )
    let restored: T
    try {
      restored = await restore(ref)
    } catch (error) {
      await discardStaged(db.name, ref.rev)
      throw error
    }
    await commitStagedProviderSecrets(db.name, ref.rev).catch(() => undefined)
    return restored
  })
}

// The dedicated CLI Host already resolved a private local provider profile.
// Its native chat and teammate readers must see the same selection without
// copying secrets into Dexie, a synced profile, or a renderer.
let cliSession: { settings: AppSettings; db: ReturnType<typeof getDb> } | undefined
export function bindCliSessionSettings(settings: AppSettings) {
  if (!isCliHost() || !isHeadlessHost() || cliSession) throw new Error("CLI settings unavailable")
  const binding = { settings, db: getDb() }
  cliSession = binding
  return () => {
    if (cliSession === binding) cliSession = undefined
  }
}

export async function getSettings(scope?: SettingsScope): Promise<AppSettings> {
  if (!scope && cliSession && cliSession.db === getDb()) return structuredClone(cliSession.settings)
  return (await readSettingsWithSecrets(scope)).settings
}

async function readSettingsWithSecrets(scope?: SettingsScope): Promise<{
  settings: AppSettings
  secrets: ProviderSecretState | null
  /** The stored row as read, before credentials and defaults were joined in. */
  persisted: PersistedSettingsRow | undefined
}> {
  scope?.assertActive()
  // Retried across a connection close: this read is what every window makes at
  // boot, right when the plugin table bridge closes and reopens the shared
  // connection to register plugin stores. Losing it used to strand the whole
  // window on DEFAULTS for the rest of the session (see `withDbReopenRetry`).
  // The row and the credentials joined into it come from one database, also when
  // another account was opened before the retry.
  const { dbName, persisted } = await withDbReopenRetry(
    async () => {
      scope?.assertActive()
      const db = scope?.db ?? getDb()
      const row = (await db.settings.get(SINGLETON_ID)) as PersistedSettingsRow | undefined
      return { dbName: db.name, persisted: row }
    },
    undefined,
    { acrossAccounts: true }
  )
  scope?.assertActive()
  // Forward-compat: merge defaults under the persisted row so older installs
  // pick up new fields (e.g., searchProviders) without a schema migration.
  if (!persisted) {
    return {
      settings: { ...DEFAULTS, webReader: freshInstallWebReader(), ...resolveLocalePreference() },
      secrets: null,
      persisted: undefined,
    }
  }
  const hydrated = await hydrateProviderSecrets(dbName, persisted, scope)
  scope?.assertActive()
  const row = hydrated.row
  return { settings: normalizeSettingsRow(row), secrets: hydrated.state, persisted }
}

function normalizeSettingsRow(row: AppSettings): AppSettings {
  const reader = normalizeWebReaderSettings(row.webReader)
  const webReader =
    reader.source === "unsupported-version"
      ? (reader.preserved ?? reader.effective)
      : reader.effective
  const autoRouting = mergeAutoRouting(row.autoRouting)
  const routingConfig = {
    ...DEFAULT_ROUTING_CONFIG,
    ...(row.routingConfig ?? {}),
    strategy: row.routingConfig?.strategy ?? autoRouting.strategy,
  }
  const customSearchSources = (row.customSearchSources ?? []).map(
    (source) => normalizeCustomSearchSource(source) ?? source
  )
  // A research source is either a real search provider (the "Preferred
  // providers" pills, which are `SEARCH_PROVIDERS` keys — NOT the small
  // provider subset in `SEARCH_SOURCES`), a built-in domain source, or a
  // custom domain source. Omitting the provider ids here silently discarded
  // every provider preference on the next read.
  const validSearchSourceIds = new Set<string>([
    ...Object.keys(SEARCH_PROVIDERS),
    ...SEARCH_SOURCES.map((source) => source.id),
    ...customSearchSources.map((source) => source.id),
  ])
  return {
    ...DEFAULTS,
    ...row,
    webReader,
    searchProviders: mergeSearchProviders(row.searchProviders),
    ...resolveLocalePreference(row),
    customSearchSources: customSearchSources as AppSettings["customSearchSources"],
    defaultSearchSources: (row.defaultSearchSources ?? []).filter((id) =>
      validSearchSourceIds.has(id)
    ),
    ttsProvider: normalizeTTSProvider(row.ttsProvider),
    // Nested objects need their own forward-compat merge — a v1 row that
    // shipped without `builtinTools.shellAdvanced` would otherwise drop the
    // default when we eventually add it.
    builtinTools: mergeBuiltinTools(row.builtinTools),
    background: { ...DEFAULT_BACKGROUND_SETTINGS, ...(row.background ?? {}) },
    wallpapers: row.wallpapers ?? [],
    customCss: row.customCss ?? "",
    customCssEnabled: row.customCssEnabled ?? false,
    importedVscodeThemes: row.importedVscodeThemes ?? [],
    networkProxy: { ...DEFAULT_NETWORK_PROXY_SETTINGS, ...(row.networkProxy ?? {}) },
    // Normalize so rows written before the breaker settings existed (or with
    // out-of-range values) read back as a complete, clamped config.
    searchProviderHealth: normalizeSearchProviderHealthSettings(row.searchProviderHealth),
    webTools: { ...(row.webTools ?? {}), enabled: row.webTools?.enabled ?? true },
    cliBridge: { autoSync: row.cliBridge?.autoSync ?? false },
    updates: { ...DEFAULT_UPDATE_SETTINGS, ...(row.updates ?? {}) },
    liveVoice: {
      ...DEFAULT_LIVE_VOICE_SETTINGS,
      ...(row.liveVoice ?? {}),
      // Deployments are a replace-not-merge list: spreading defaults under a
      // user's array would resurrect entries they deleted.
      deployments: row.liveVoice?.deployments ?? DEFAULT_LIVE_VOICE_SETTINGS.deployments,
    },
    videoGeneration: { ...DEFAULT_VIDEO_GENERATION_SETTINGS, ...(row.videoGeneration ?? {}) },
    biometricRequiredFor: {
      ...DEFAULT_BIOMETRIC_GUARD,
      ...(row.biometricRequiredFor ?? {}),
    },
    behaviorTelemetry: {
      ...DEFAULTS.behaviorTelemetry!,
      ...(row.behaviorTelemetry ?? {}),
      enabled: row.behaviorTelemetry?.enabled ?? DEFAULTS.behaviorTelemetry!.enabled,
      destinations: {
        ...DEFAULTS.behaviorTelemetry!.destinations,
        ...(row.behaviorTelemetry?.destinations ?? {}),
      },
      categories: {
        ...DEFAULTS.behaviorTelemetry!.categories,
        ...(row.behaviorTelemetry?.categories ?? {}),
      },
    },
    ocrSettings: mergeOcrSettings(row.ocrSettings),
    storageRetention: {
      traceRetentionDays:
        row.storageRetention?.traceRetentionDays ??
        DEFAULTS.storageRetention?.traceRetentionDays ??
        30,
    },
    gitSettings: {
      ...DEFAULT_GIT_SETTINGS,
      ...(row.gitSettings ?? {}),
      commitMessageAI: {
        ...DEFAULT_GIT_SETTINGS.commitMessageAI,
        ...(row.gitSettings?.commitMessageAI ?? {}),
      },
      reviewAI: {
        enabled: false,
        ...DEFAULT_GIT_SETTINGS.reviewAI,
        ...(row.gitSettings?.reviewAI ?? {}),
      },
      explainAI: {
        enabled: false,
        ...DEFAULT_GIT_SETTINGS.explainAI,
        ...(row.gitSettings?.explainAI ?? {}),
      },
    },
    // Forward-compat: a row saved before sidebar customization existed has no
    // `sidebarLayout` — fall back to the default so the rail renders pinned
    // features + "More". Arrays replace wholesale (an explicit empty `pinned`
    // is a deliberate user choice, not a missing field).
    sidebarLayout: { ...DEFAULT_SIDEBAR_LAYOUT, ...(row.sidebarLayout ?? {}) },
    // `titleBarLayout` / `statusBarLayout` are deliberately NOT seeded here:
    // `components/shell/use-bar-layout.ts` resolves an absent layout to the
    // shipped default, so a later change to that default reaches every install
    // that never customized the bar.
    profile: { ...DEFAULT_USER_PROFILE, ...(row.profile ?? {}) },
    conversationTitle: { ...DEFAULTS.conversationTitle, ...(row.conversationTitle ?? {}) },
    conversationTimeline: {
      ...DEFAULTS.conversationTimeline,
      ...(row.conversationTimeline ?? {}),
      labelSummary: {
        ...DEFAULTS.conversationTimeline?.labelSummary,
        ...(row.conversationTimeline?.labelSummary ?? {}),
      },
    },
    conversationSidebar: {
      ...DEFAULTS.conversationSidebar,
      ...(row.conversationSidebar ?? {}),
    },
    routingConfig,
    autoRouting: { ...autoRouting, strategy: routingConfig.strategy },
    id: SINGLETON_ID,
  }
}

function mergeAutoRouting(stored: Partial<AutoRoutingSettings> | undefined): AutoRoutingSettings {
  return {
    ...DEFAULT_AUTO_ROUTING,
    ...(stored ?? {}),
    strategy: stored?.strategy ?? DEFAULT_AUTO_ROUTING.strategy,
    enabled: stored?.enabled ?? DEFAULT_AUTO_ROUTING.enabled,
    defaultSelection: stored?.defaultSelection ?? DEFAULT_AUTO_ROUTING.defaultSelection,
    preferredProviders: stored?.preferredProviders ?? [],
    excludedProviders: stored?.excludedProviders ?? [],
    dataPolicy: {
      ...DEFAULT_AUTO_ROUTING.dataPolicy,
      ...(stored?.dataPolicy ?? {}),
    },
    thresholds: {
      ...DEFAULT_AUTO_ROUTING.thresholds,
      ...(stored?.thresholds ?? {}),
    },
    candidateAliases: stored?.candidateAliases?.length
      ? [...stored.candidateAliases]
      : [...DEFAULT_AUTO_ROUTING.candidateAliases],
  }
}

/**
 * Forward-compat merge for OCR settings. Nested `platformOverrides` is shallow-
 * merged so adding a new OS bucket in DEFAULT_OCR_SETTINGS surfaces on existing
 * installs without losing the user's manual reorderings.
 */
function mergeOcrSettings(stored: UserOcrSettings | undefined): UserOcrSettings {
  const merged: UserOcrSettings = { ...DEFAULT_OCR_SETTINGS, ...(stored ?? {}) }
  merged.platformOverrides = {
    ...(DEFAULT_OCR_SETTINGS.platformOverrides ?? {}),
    ...(stored?.platformOverrides ?? {}),
  }
  merged.providerConfig = { ...(stored?.providerConfig ?? {}) }
  merged.providerEnabled = { ...(stored?.providerEnabled ?? {}) }
  return merged
}

function mergeSearchProviders(
  patch: AppSettings["searchProviders"],
  current?: AppSettings["searchProviders"]
): Record<SearchProviderType, SearchProviderSettings> {
  const merged = { ...DEFAULT_SEARCH_PROVIDER_SETTINGS, ...current }
  for (const id of Object.keys(merged) as SearchProviderType[]) {
    merged[id] = { ...DEFAULT_SEARCH_PROVIDER_SETTINGS[id], ...current?.[id], ...patch?.[id] }
  }
  return merged
}

function mergeBuiltinTools(stored: BuiltinToolsConfig | undefined): BuiltinToolsConfig {
  return { ...DEFAULT_BUILTIN_TOOLS, ...(stored ?? {}) }
}

// Serialize concurrent saveSettings calls. The function is read-modify-write
// at the DB layer (getSettings → merge → put), so two concurrent invocations
// would each `getSettings()` against the same persisted row and the second
// `put` would clobber the first's patch. That race wiped customThemes in
// production when createCustomTheme + setActiveCustomTheme fired together —
// the fire-and-forget setActiveCustomTheme save read stale state and
// overwrote the new theme row. Chaining onto a single tail Promise gives
// us a strict per-process write order without needing a mutex library.
let saveQueue: Promise<unknown> = Promise.resolve()

type SettingsPatch = Partial<Omit<AppSettings, "id">>
type SettingsInput = SettingsPatch | ((current: AppSettings) => SettingsPatch | null)

export interface SaveSettingsOptions {
  /**
   * Whether a paired client should also enqueue this patch for its host.
   *
   * Defaults to `true`: every call site is a user edit, and mirroring is what
   * makes a setting changed on the phone actually reach the desktop. Pass
   * `false` for writes the user did not make — boot-time repairs and seeds —
   * so a local cleanup is not replayed onto the host as an intentional edit.
   */
  mirrorToHost?: boolean
  /**
   * Internal (adoption): write only when the row resolved a copied blob to
   * adopt, and call this when it did.
   */
  onlyForCopiedProviderSecrets?: () => void
  /**
   * Stamp `webdavSync.lastSyncAt` with the exact `updatedAt` committed inside
   * this transaction so the WebDAV auto-upload dirty check never observes a
   * self-inflicted `settings.updatedAt > Date.parse(webdavSync.lastSyncAt)`.
   */
  stampWebDavLastSyncAt?: boolean
}

/**
 * Merge a patch into the settings row.
 *
 * A function is called inside the save queue with the row as it is then, and
 * may run again when the connection had to be reopened or another window saved
 * in between. It returns the keys to write, or null to leave the row alone. Use
 * one whenever the new value depends on the old one: a value computed before the
 * queue overwrites every edit that was saved in between.
 *
 * The save belongs to the account that is active when this is called. An account
 * switch waits for it; one that did not wait ends it with
 * `DatabaseScopeChangedError`, and nothing reaches the other account.
 */
export async function saveSettings(
  input: SettingsInput,
  options: SaveSettingsOptions & { scope?: SettingsScope } = {}
): Promise<AppSettings> {
  const scope = options.scope ?? activeSettingsScope()
  // Same connection-close exposure as the read, with a worse failure: a patch
  // dropped mid-boot is a setting the user watched themselves change and then
  // lose. The whole read-modify-write retries as a unit — re-reading `current`
  // is what keeps the merge correct on the second pass.
  const next = saveQueue.then(() =>
    withDbReopenRetry(async () => {
      let saved = await saveOnce(input, options, scope)
      while (!saved) saved = await saveOnce(input, options, scope)
      return saved
    })
  )
  // Swallow rejection on the queue tail so a single failure doesn't poison
  // every subsequent caller — each awaiter still gets their own rejected
  // Promise via the `next` reference returned below.
  saveQueue = next.catch(() => undefined)
  return holdAccountSwitchUntil(next)
}

/** The account whose database is active now, for a write that is carried out later. */
function activeSettingsScope(): SettingsScope {
  const { assertActive } = captureDatabaseScope()
  return {
    assertActive,
    // Read again at each use: the connection is replaced when it is reopened.
    get db() {
      return getDb()
    },
  }
}

/**
 * One read-merge-write of {@link saveSettings}. Null when another window changed
 * the row in between and the patch has to be worked out again from what is
 * stored now.
 */
async function saveOnce(
  input: SettingsInput,
  options: SaveSettingsOptions,
  scope: SettingsScope
): Promise<AppSettings | null> {
  scope.assertActive()
  const {
    settings: current,
    secrets: secretState,
    persisted: base,
  } = await readSettingsWithSecrets(scope)
  scope.assertActive()
  if (
    options.onlyForCopiedProviderSecrets &&
    !(secretState && hasCopiedProviderSecretsToAdopt(secretState))
  ) {
    return current
  }
  const patch = typeof input === "function" ? input(current) : input
  if (patch === null) return current
  const locale = resolveLocalePreference({
    ...current,
    ...patch,
    // All existing language-only setters express a manual selection.
    ...(patch.language !== undefined && patch.languageMode === undefined
      ? { languageMode: "manual" }
      : {}),
  })
  const merged: AppSettings = {
    ...current,
    ...patch,
    // Portable profile imports contain preferences only. Merge each
    // provider so omitted local credentials/endpoints remain on this host;
    // explicit local writes (including clearing a key) still take effect.
    ...(patch.searchProviders !== undefined
      ? {
          searchProviders: mergeSearchProviders(patch.searchProviders, current.searchProviders),
        }
      : {}),
    ...locale,
    id: SINGLETON_ID,
  }
  delete (merged as PersistedSettingsRow)[PROVIDER_SECRETS_REF_FIELD]
  const targetDb = scope.db
  const persistable = persistableSettingsRow(targetDb.name, merged, secretState)

  /** The credentials staged, the row written, the credentials committed. Null: see above. */
  const write = async () => {
    // Another window may have replaced the credential set while this one waited
    // for the lock. Staging over the older one would drop what it staged.
    if (persistable.blob !== "keep") {
      const stored = (await targetDb.settings.get(SINGLETON_ID)) as PersistedSettingsRow | undefined
      if (
        !secretRefsEqual(stored?.[PROVIDER_SECRETS_REF_FIELD], base?.[PROVIDER_SECRETS_REF_FIELD])
      ) {
        return null
      }
    }
    const persisted =
      persistable.blob === "write"
        ? await stageCredentials(targetDb.name, persistable, secretState)
        : persistable
    const ours = withStoredLanguage(persisted.row, base, patch, locale.languageMode)
    let written: PersistedSettingsRow | null
    try {
      // The paired-client mirror is resolved before the transaction: a dynamic
      // import inside it would let IndexedDB commit under the await.
      const mirror =
        options.mirrorToHost === false
          ? null
          : (await import("@/lib/settings/mirror-to-host")).prepareSettingsMirror(targetDb)
      scope.assertActive()
      const stores = mirror
        ? [targetDb.settings, targetDb.mobileOutboundQueue]
        : [targetDb.settings]
      written = await targetDb.transaction("rw", stores, async () => {
        scope.assertActive()
        // The row as it is now. The account sync applier, a paired Host pull
        // or another window may have written it since `base` was read.
        const theirs = (await targetDb.settings.get(SINGLETON_ID)) as
          PersistedSettingsRow | undefined
        // What was worked out from `base` is stale: the credential set this save
        // built lacks a key the other one stored, and a function has not seen the
        // edit it would write over.
        if (
          !secretRefsEqual(
            theirs?.[PROVIDER_SECRETS_REF_FIELD],
            base?.[PROVIDER_SECRETS_REF_FIELD]
          ) ||
          (typeof input === "function" && theirs?.updatedAt !== base?.updatedAt)
        ) {
          return null
        }
        // Their keys survive unless this patch names the same key.
        const row = mergeConcurrentSettingsRow<PersistedSettingsRow>({
          base,
          ours,
          theirs,
          explicit: explicitSettingsKeys(patch),
          oursOnly: new Set(["id", "updatedAt"]),
        })
        // Bump `updatedAt` on every write so the companion sync source can
        // tell when the singleton changed and re-emit it to paired phones
        // (`lib/sync/desktop-sync-source.ts:readSettingsDelta`). Never behind
        // what is stored, so a cursor taken from it still moves forward.
        row.updatedAt = Math.max(Date.now(), Number(theirs?.updatedAt ?? 0) + 1)
        if (options.stampWebDavLastSyncAt) {
          row.webdavSync = {
            ...row.webdavSync,
            lastSyncAt: new Date(row.updatedAt).toISOString(),
          }
        }
        await targetDb.settings.put(row)
        // In the same transaction: a paired client's edit either lands
        // locally together with the job that carries it to its Host, or not
        // at all. A local value the Host never hears of is a silent split.
        if (mirror) await mirror.enqueue(patch)
        return row
      })
    } catch (error) {
      await discardStaged(targetDb.name, persisted.stagedRev)
      throw error
    }
    if (!written) {
      await discardStaged(targetDb.name, persisted.stagedRev)
      return null
    }
    if (persisted.stagedRev) {
      await commitStagedProviderSecrets(targetDb.name, persisted.stagedRev).catch(() => undefined)
    } else if (persisted.blob === "delete") {
      await deleteProviderSecrets(targetDb.name).catch(() => undefined)
    }
    return { row: written, adoptedFrom: persisted.adoptedFrom }
  }
  const written = await (persistable.blob === "keep"
    ? write()
    : withProviderSecretsLock(targetDb.name, write))
  if (!written) return null
  scope.assertActive()
  const { [PROVIDER_SECRETS_REF_FIELD]: _ref, ...publicRow } = written.row
  const saved = normalizeSettingsRow(
    joinSettingsSecrets(publicRow as AppSettings, persistable.secrets)
  )
  options.onlyForCopiedProviderSecrets?.()
  if (written.adoptedFrom) {
    // The copied entry belongs to a database that may since have been
    // deleted; its own row (if it still exists) keeps its own blob.
    await releaseAdoptedProviderSecrets(written.adoptedFrom).catch(() => undefined)
  }
  // ADR-0090 Phase 1: keep the derived Provider Profile Store fresh.
  // Runs inside the serialized queue so derivations observe writes in
  // order; awaited so a caller that immediately reads profiles sees the
  // updated set, but failures never poison the settings save itself.
  if ("providerSettings" in patch || "customProviders" in patch) {
    try {
      const { syncProviderProfilesFromSettings } =
        await import("@/lib/settings/provider-profile-sync")
      scope.assertActive()
      await syncProviderProfilesFromSettings(saved, targetDb)
    } catch {
      // The profile store is a re-derivable projection; a failed sync is
      // recovered by the next provider-touching save.
    }
  }
  scope.assertActive()
  return saved
}

async function discardStaged(dbName: string, rev: string | undefined): Promise<void> {
  if (rev) await discardStagedProviderSecrets(dbName, rev).catch(() => undefined)
}

/**
 * The `language` a row stores. It is a shared setting (it syncs between a
 * person's devices), while following the operating system is this device's
 * own choice (`languageMode`, device-local). In system mode the language a
 * read resolves is this machine's, not a choice: storing it turned every
 * unrelated save on a device that follows English into a change of the shared
 * language that overwrote another device's manual Chinese. So in system mode
 * the row keeps the shared value it had, and only an explicit `language` in
 * the patch replaces it.
 */
function withStoredLanguage(
  row: PersistedSettingsRow,
  base: PersistedSettingsRow | undefined,
  patch: Partial<Omit<AppSettings, "id">>,
  mode: "system" | "manual"
): PersistedSettingsRow {
  if (mode !== "system") return row
  const language = Object.hasOwn(patch, "language") ? patch.language : base?.language
  const out = { ...row }
  if (language === undefined) delete out.language
  else out.language = language
  return out
}

/**
 * Keys this save asked to change, which win over a concurrent writer's change
 * of the same key: the patch's own keys, and the locale pair when the patch set
 * either half.
 */
function explicitSettingsKeys(patch: SettingsPatch): Set<string> {
  const keys = new Set<string>(Object.keys(patch))
  if (keys.has("language") || keys.has("languageMode")) {
    keys.add("language")
    keys.add("languageMode")
  }
  return keys
}

function secretRefsEqual(a: ProviderSecretsRef | undefined, b: ProviderSecretsRef | undefined) {
  return a?.db === b?.db && a?.rev === b?.rev
}

interface PersistableSettingsRow {
  /** The row without credentials, with the pointer that applies when the blob is kept. */
  row: PersistedSettingsRow
  secrets: SettingsSecretSet
  adoptedFrom?: string
  /** What has to happen to the database's secret blob. */
  blob: "keep" | "write" | "delete"
  /** The revision written ahead of the row, once it is. */
  stagedRev?: string
}

/**
 * Split credentials off the merged row (ADR-0256 §4). The secret blob is only
 * written when the credentials changed. When the secret store is unavailable, a
 * save that does not change credentials keeps what the row already had; one that
 * does is refused before anything is written.
 */
function persistableSettingsRow(
  dbName: string,
  merged: AppSettings,
  state: ProviderSecretState | null
): PersistableSettingsRow {
  const { publicRow, secrets } = splitSettingsSecrets(merged)
  const resolution: ProviderSecretResolution = state?.resolution ?? { status: "ok", blob: null }
  if (resolution.status === "unavailable") {
    return withoutBlobWrite(publicRow, secrets, state, resolution.error)
  }

  const stored = resolution.blob
  const adoptedFrom = resolution.adoptFrom
  const ownsStored = stored !== null && stored.db === dbName && adoptedFrom === undefined

  if (isEmptySecretSet(secrets)) {
    return { row: publicRow, secrets, adoptedFrom, blob: ownsStored ? "delete" : "keep" }
  }
  if (
    ownsStored &&
    state?.ref?.db === dbName &&
    state.ref.rev === stored.rev &&
    secretSetsEqual(stored.secrets, secrets)
  ) {
    return {
      row: { ...publicRow, [PROVIDER_SECRETS_REF_FIELD]: state.ref },
      secrets,
      blob: "keep",
    }
  }
  return { row: publicRow, secrets, adoptedFrom, blob: "write" }
}

/**
 * The row for a store that cannot take a write. A save whose credentials equal
 * what the blob held when it was read changed no credential, so the row keeps
 * its pointer exactly as it was.
 */
function withoutBlobWrite(
  publicRow: AppSettings,
  secrets: SettingsSecretSet,
  state: ProviderSecretState | null,
  cause: unknown
): PersistableSettingsRow {
  const stored = state?.resolution.status === "ok" ? state.resolution.blob?.secrets : undefined
  if (!secretSetsEqual(secrets, stored)) {
    throw cause instanceof ProviderSecretStoreUnavailableError
      ? cause
      : new ProviderSecretStoreUnavailableError(cause)
  }
  const row: PersistedSettingsRow = { ...publicRow }
  if (state?.ref) row[PROVIDER_SECRETS_REF_FIELD] = state.ref
  return { row, secrets, blob: "keep" }
}

async function stageCredentials(
  dbName: string,
  persistable: PersistableSettingsRow,
  state: ProviderSecretState | null
): Promise<PersistableSettingsRow> {
  try {
    const ref = await stageProviderSecrets(dbName, persistable.secrets, state?.ref)
    return {
      ...persistable,
      row: { ...persistable.row, [PROVIDER_SECRETS_REF_FIELD]: ref },
      stagedRev: ref.rev,
    }
  } catch (error) {
    if (!(error instanceof ProviderSecretStoreUnavailableError)) throw error
    return withoutBlobWrite(persistable.row, persistable.secrets, state, error)
  }
}

export async function addAlwaysAllow(toolName: string): Promise<void> {
  await saveSettings(({ alwaysAllowTools }) =>
    alwaysAllowTools.includes(toolName)
      ? null
      : { alwaysAllowTools: [...alwaysAllowTools, toolName] }
  )
}

export async function removeAlwaysAllow(toolName: string): Promise<void> {
  await saveSettings(({ alwaysAllowTools }) => ({
    alwaysAllowTools: alwaysAllowTools.filter((t) => t !== toolName),
  }))
}
