"use client"

/**
 * Zustand store managing persistent application settings, appearance preferences,
 * provider configurations, onboarding progress, and locale state.
 * Synchronizes updates with Dexie storage and broadcasts settings changes across
 * application windows.
 */
import { loggers } from "@cognia/logging"
import { explicitHostPersonalSinkContext } from "@/lib/execution/personal-sink"

import {
  DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
  getBehaviorTelemetrySettings,
  saveBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"
import { create } from "zustand"
import { readBootLocalePreference, resolveLocalePreference } from "@/lib/i18n/locale-preference"
import { getWindowRole, isSecondaryOverlayRole } from "@/lib/platform/window-role"
import type {
  AppSettings,
  AppLanguage,
  AppTheme,
  BuiltinToolsConfig,
  OnboardingPath,
  OnboardingProfile,
  OnboardingMode,
  OnboardingStepId,
  UpdateCenterSettings,
  UpdateSettings,
  WebReaderSettingsV1,
  WebReaderId,
  WebReaderEntry,
  WebReaderDistillation,
} from "@cognia/agent-config-types"
import { freshInstallWebReader, normalizeWebReaderSettings } from "@/lib/web/reader/reader-settings"
import {
  DEFAULT_BUILTIN_TOOLS,
  DEFAULT_UPDATE_CENTER_SETTINGS,
  DEFAULT_UPDATE_SETTINGS,
  initialOnboardingProgress,
} from "@cognia/agent-config-types"
import { createDiagnostic } from "@cognia/diagnostics"
import { dispatchDiagnostic } from "@/lib/diagnostics/bus"
import type {
  ColorThemePreset,
  CustomTheme,
  ThemeChoice,
} from "@cognia/plugin-contract/types/plugin/plugin"
import {
  dropTheme,
  pickTheme,
  type ThemePointerPatch,
  type ThemeSlot,
} from "@/lib/appearance/theme-pointers"
import type {
  AutoModeSettings,
  BackgroundSettings,
  CustomCssScope,
  ImportedThemeRecord,
  MonacoLinkSettings,
  Wallpaper,
  LockScreenSettings,
} from "@cognia/plugin-contract/types/appearance/index"
import {
  DEFAULT_AUTOMODE,
  DEFAULT_BACKGROUND_SETTINGS,
  DEFAULT_LOCK_SCREEN,
  DEFAULT_MONACO_LINK,
  DEFAULT_MOTION,
} from "@cognia/plugin-contract/types/appearance/index"
import { sanitizeAppearanceSettingsRow } from "@/lib/appearance/appearance-config-io"
import {
  clearLocalAutoModeManualOverride,
  recordLocalAutoModeManualOverride,
} from "@/lib/appearance/auto-mode"
import type {
  CustomModelMetadata,
  CustomProviderSettings,
  ProviderUIPreferences,
  UserProviderSettings,
} from "@cognia/provider-types/provider"

// Re-export rich provider types so existing components that import them
// from "@/stores/settings/settings-store" (matching Cognia's pattern)
// resolve cleanly without rewiring every component.
export type {
  CustomModelMetadata,
  CustomProviderSettings,
  ProviderUIPreferences,
  UserProviderSettings,
}
import { addAlwaysAllow, getSettings, removeAlwaysAllow, saveSettings } from "@/lib/db/settings"
import {
  captureDatabaseScope,
  DatabaseScopeChangedError,
  getDb,
  type CogniaDB,
} from "@/lib/db/schema"
import { registerAccountStorageLifecycle } from "@/lib/accounts/account-storage-registry"
import { holdAccountSwitchUntil } from "@/lib/accounts/pending-write-flush"
import {
  resolveSkillPanelPrefs,
  type PartialLastSkillView,
  type PartialSkillPanelPrefs,
  type SkillPanelPrefs,
} from "@/lib/skills/preferences"
import { emitSystemBusEvent, SystemEvents } from "@/lib/plugin/messaging/message-bus"
import {
  anthropicHostConnection,
  isCcswitchRelayReplaced,
  withoutCcswitchRelay,
  type AnthropicConnection,
} from "@/lib/ai/providers/ccswitch-relay-env"
import { setProviderEnv } from "@/lib/ai/providers/sidecar-credentials"
import { restartSidecar } from "@/lib/native/local-runtime"
import { isTauri } from "@/lib/tauri"
import type {
  CustomSearchSource,
  SafeSearchLevel,
  SearchDepth,
  SearchProviderHealthSettings,
  SearchProviderSettings,
  SearchProviderType,
  SearchRecency,
  SearchType,
  SearchUsageEntry,
  SourceVerificationSettings,
} from "@cognia/web-search/types"
import {
  DEFAULT_SEARCH_PROVIDER_SETTINGS,
  createDefaultSearchUsageEntry,
  createDefaultSearchUsageStats,
  isProviderConfigured,
  normalizeSearchProviderHealthSettings,
} from "@cognia/web-search/types"
import { getProviderHealth } from "@cognia/web-search/provider-health"
import {
  DEFAULT_ROUTING_CONFIG,
  type ModelMapping,
  type RoutingConfig,
} from "@cognia/provider-types/model-mapping"
import type { BuiltInPresetId } from "@cognia/provider-types/routing-presets"
import { DEFAULT_ROUTING_PRESETS_STATE } from "@cognia/provider-types/routing-presets"
import { adaptPresetToProviders, getBuiltInPreset } from "@cognia/provider-routing/built-in-presets"
import { tierRankingInput } from "@cognia/provider-routing/build-preview-engine"
import { AliasNameError, aliasNameProblem } from "@/lib/ai/routing/alias-name"
import { aliasesFollowHost } from "@/lib/ai/routing/alias-authority"
import { currentTierMappings } from "@/lib/ai/routing/default-tiers"
import type { RowPatch, SettingsEdit } from "@/lib/settings/provider-mutations"
import type { ImportResolution, ProviderExportData } from "@/lib/settings/provider-transfer"
import type { RetrievalRuntimePort } from "@/types/modules/ports/retrieval-runtime"
import { shareUnchanged } from "@/lib/utils/share-unchanged"

const settingsLog = loggers.store.child("settings")

interface SettingsState {
  settings: AppSettings | null
  loaded: boolean
  /**
   * True when `load()` fell back to `DEFAULTS` because the Dexie read threw.
   *
   * This is NOT cosmetic. Without it the whole session silently runs on default
   * settings — no provider, no API key, no theme — and the user has no way to
   * tell that from "I never configured this". The flag drives
   * `components/error/settings-load-failed-banner.tsx`, which stays on screen
   * until a retry succeeds.
   *
   * Note that persistence itself stays safe while this is set: `saveSettings`
   * re-reads the row from Dexie inside its retry wrapper and merges the patch
   * onto *that*, never onto the in-memory defaults — so a write cannot clobber
   * the real settings. The damage is purely that the session runs blind.
   */
  loadFailed: boolean
  /** Raw failure text for the banner's diagnostics / crash report. */
  loadError: string | null
  /** Clear `loadFailed` and re-run `load()`. Resolves once the retry settles. */
  retryLoad: () => Promise<void>
  /**
   * Read the settings row of `db` back into a loaded store, after another
   * writer changed it (account sync, a paired Host pull or write, another
   * window). Nothing is set when `db` stopped being the active database before
   * the read finished, so a late answer from a database just switched away
   * from never replaces the current one's settings.
   */
  refreshFromDatabase: (db: CogniaDB) => Promise<void>
  load: () => Promise<void>
  /**
   * Save settings. Pass a function when the new value depends on the stored
   * one: it runs in the save queue, on the row as it is then.
   */
  save: (patch: SettingsEdit | ((current: AppSettings) => SettingsEdit)) => Promise<void>
  /** Serialize partial updater preference writes so rapid controls cannot overwrite each other. */
  saveUpdateSettings: (
    patch: Partial<UpdateSettings> | { updateCenter: Partial<UpdateCenterSettings> }
  ) => Promise<void>
  /**
   * Restore settings to their defaults. With `keys`, resets just those keys
   * (per-section reset); without, resets all preferences but keeps credentials
   * and identity fields. Reuses `save` so all persistence side-effects run.
   */
  resetSettings: (keys?: (keyof AppSettings)[]) => Promise<void>
  toggleAlwaysAllow: (toolName: string, allow: boolean) => Promise<void>
  /**
   * Toggle a single category in `AppSettings.builtinTools`. The next agent
   * turn picks up the change via `lib/claude/build-options.ts`. Returns the
   * promise from `saveSettings` so callers can await persistence.
   */
  setBuiltinToolEnabled: (category: keyof BuiltinToolsConfig, enabled: boolean) => Promise<void>
  setWebToolsEnabled: (enabled: boolean) => Promise<void>
  /** Use Cognia's multi-provider web tools even where the runtime has natives. */
  setWebToolsPreferCognia: (preferCognia: boolean) => Promise<void>
  setWebToolsPreferCogniaSearch: (preferCogniaSearch: boolean) => Promise<void>
  setWebToolsPreferCogniaFetch: (preferCogniaFetch: boolean) => Promise<void>
  setWebReader: (next: Partial<WebReaderSettingsV1>) => Promise<void>
  setWebReaderEntry: (id: WebReaderId, patch: Partial<WebReaderEntry>) => Promise<void>
  setWebReaderDistillation: (mode: WebReaderDistillation) => Promise<void>
  setWebReaderExternalFallback: (mode: WebReaderSettingsV1["externalFallback"]) => Promise<void>
  setWebReaderDefault: (id: WebReaderId | "auto") => Promise<void>
  setWebToolsAllowPrivateHosts: (allowPrivateHosts: boolean) => Promise<void>
  setWebToolsAlwaysDistill: (alwaysDistill: boolean) => Promise<void>
  setSkillToolEnabled: (enabled: boolean) => Promise<void>
  setSlashCommandToolEnabled: (enabled: boolean) => Promise<void>
  setTeamCollaborationToolEnabled: (enabled: boolean) => Promise<void>
  setSpawnTaskToolEnabled: (enabled: boolean) => Promise<void>
  setSessionMessagingToolEnabled: (enabled: boolean) => Promise<void>
  setTemplateToolsEnabled: (enabled: boolean) => Promise<void>
  setPetToolsEnabled: (enabled: boolean) => Promise<void>

  // ---- Built-in agent runtime actions ----
  /**
   * Toggle automatic routing fallback retries. When `true` (default), a
   * `session_ended` with a transient error and a non-empty
   * `aliasResolution.fallbackEntries` will re-issue the turn against the
   * next entry. Setting `false` keeps the original error visible.
   */
  setRoutingFallbackEnabled: (enabled: boolean) => Promise<void>

  /**
   * Toggle the desktop → cognia CLI auto-sync. When enabled, the desktop
   * pushes its agent config + provider credentials into the CLI home on boot
   * (and immediately on enable). Default off. See `lib/cli-bridge/`.
   */
  setCliBridgeAutoSync: (enabled: boolean) => Promise<void>

  /**
   * Update one or both skill-bundle mirror toggles. Defaults are
   * `{ claude: true, codex: true }` so the writer can rely on a complete
   * pair after this call. The cognia-owned canonical at
   * `<appData>/cognia/skills/<id>/` is always written and is not toggleable.
   */
  setSkillBundleMirrors: (patch: { claude?: boolean; codex?: boolean }) => Promise<void>

  /**
   * Merge a partial Skills-panel preferences patch over the current value and
   * persist. Mirrors `setSkillBundleMirrors`: the resolver applies defaults at
   * read time, so a patch need only carry the changed fields.
   */
  setSkillPanelPrefs: (patch: PartialSkillPanelPrefs) => Promise<void>
  /**
   * Persist the last Skills-panel view snapshot (tab + sort + non-query
   * filters). Callers should only invoke this when `rememberLastView` is on.
   */
  setLastSkillView: (patch: PartialLastSkillView) => Promise<void>

  // ---- Web search actions (all persist via saveSettings) ----
  setSearchEnabled: (v: boolean) => Promise<void>
  setSearchMaxResults: (n: number) => Promise<void>
  setSearchFallbackEnabled: (v: boolean) => Promise<void>
  setSearchMaxRetries: (n: number) => Promise<void>
  setDefaultSearchProvider: (p: SearchProviderType) => Promise<void>
  setSearchProviderEnabled: (
    id: SearchProviderType | readonly SearchProviderType[],
    enabled: boolean
  ) => Promise<void>
  setSearchProviderApiKey: (id: SearchProviderType, key: string) => Promise<void>
  setSearchProviderPriority: (id: SearchProviderType, p: number) => Promise<void>
  setSearchProviderSettings: (
    id: SearchProviderType,
    patch: Partial<SearchProviderSettings>
  ) => Promise<void>

  // Default options
  setDefaultSearchType: (t: SearchType) => Promise<void>
  setDefaultSearchDepth: (d: SearchDepth) => Promise<void>
  setDefaultSearchRecency: (r: SearchRecency) => Promise<void>
  setDefaultSearchCountry: (c: string) => Promise<void>
  setDefaultSearchLanguage: (lang: string) => Promise<void>
  setDefaultIncludeDomains: (domains: string[]) => Promise<void>
  setDefaultExcludeDomains: (domains: string[]) => Promise<void>
  setDefaultIncludeAnswer: (v: boolean) => Promise<void>
  setDefaultIncludeRawContent: (v: boolean) => Promise<void>

  // Cache
  setSearchCacheEnabled: (v: boolean) => Promise<void>
  setSearchCacheTTL: (ms: number) => Promise<void>
  setSearchCacheMaxEntries: (n: number) => Promise<void>

  // Provider circuit breaker — persisted config, applied to the shared
  // in-memory breaker immediately (no reload needed).
  setSearchProviderHealthSettings: (patch: Partial<SearchProviderHealthSettings>) => Promise<void>
  /** Clear in-memory breaker state for one provider (or all). No persistence. */
  resetSearchProviderHealth: (providerId?: SearchProviderType) => void

  // Safety
  setSearchSafeSearchEnabled: (v: boolean) => Promise<void>
  setSearchSafeSearchLevel: (level: SafeSearchLevel) => Promise<void>

  // Source verification
  setSourceVerificationSettings: (s: SourceVerificationSettings) => Promise<void>

  // Usage tracking
  /**
   * Synchronous: updates the in-memory store immediately and fires a Dexie
   * write in the background. Call sites (the search service) shouldn't
   * await — usage stats are best-effort and shouldn't block search latency.
   */
  incrementSearchUsage: (
    providerId: SearchProviderType,
    responseTime: number,
    success: boolean
  ) => void
  resetSearchUsageStats: () => Promise<void>

  // Custom research sources
  addCustomSearchSource: (s: CustomSearchSource) => Promise<void>
  removeCustomSearchSource: (id: string) => Promise<void>
  setDefaultSearchSources: (ids: string[]) => Promise<void>

  // ---------------------------------------------------------------------------
  // Plugin-facing flat surface
  //
  // The plugin Theme / i18n / AI-provider APIs read these fields directly
  // off `useSettingsStore.getState()`. They are derived from `settings`
  // and kept in sync inside `applySettings()`. Setters write through to
  // Dexie via `saveSettings`, so any update is durable.
  // ---------------------------------------------------------------------------

  theme: AppTheme
  colorTheme: ColorThemePreset
  language: AppLanguage
  customThemes: CustomTheme[]
  activeCustomThemeId: string | null
  activePluginThemeId: string | null
  /** The theme dark mode uses when it has its own; the pointers above cover both otherwise. */
  darkModeTheme: ThemeChoice | null
  accentColor: string | null
  defaultProvider: string
  providerSettings: Record<string, UserProviderSettings>
  customProviders: CustomProviderSettings[]
  providerUIPreferences: ProviderUIPreferences
  providerOnboardingDismissed: boolean

  setTheme: (mode: AppTheme) => Promise<void>
  /** Use a theme in both modes, or in one of them while the other keeps what it has. */
  chooseTheme: (choice: ThemeChoice, slot?: ThemeSlot) => void
  /** Stop using a theme that is gone, in whichever mode had it. */
  dropTheme: (gone: ThemeChoice) => void
  setLanguage: (language: AppLanguage) => Promise<void>
  refreshSystemLanguage: () => void

  createCustomTheme: (theme: Omit<CustomTheme, "id">) => string
  updateCustomTheme: (id: string, updates: Partial<CustomTheme>) => void
  deleteCustomTheme: (id: string) => void
  /** Set (or clear, with null) the standalone accent color override. */
  setAccentColor: (color: string | null) => Promise<void>

  // ---- Alias routing (model mappings / strategy / presets) ----
  /** Merge a patch into `routingConfig` (strategy, constraints, timeouts). */
  setRoutingConfig: (
    patch: Partial<RoutingConfig> | ((current: RoutingConfig) => Partial<RoutingConfig>)
  ) => Promise<void>
  /** Insert or replace a model-alias mapping (stamps `updatedAt`). */
  /** Rejects with an `AliasNameError` when the name is `auto` or another alias has it. */
  upsertModelMapping: (mapping: ModelMapping) => Promise<void>
  removeModelMapping: (mappingId: string) => Promise<void>
  /** Bring the tier aliases the user never edited up to the current providers. */
  refreshTierMappings: () => Promise<void>
  /**
   * Activate a built-in routing preset. Snapshots the current strategy /
   * mappings / config into `routingPresets.preActivationSnapshot` first so
   * `revertRoutingPreset` can undo. `mode` decides whether preset mappings
   * merge into (alias-keyed replace) or wholesale overwrite the existing list.
   */
  activateRoutingPreset: (presetId: BuiltInPresetId, mode: "merge" | "overwrite") => Promise<void>
  /** Restore the pre-activation snapshot (no-op when none exists). */
  revertRoutingPreset: () => Promise<void>

  setDefaultProvider: (providerId: string) => Promise<void>
  /**
   * Merge `patch` into one provider's settings. `scope` pins the write to the
   * account database it was captured in: a write whose account switched away
   * rejects instead of landing in whichever account is active by then.
   */
  /**
   * Merge a patch into a provider's row. Pass a function when the patch depends
   * on the row (a key pool, a nested block): it gets the row as it is when the
   * write runs. Two patches computed from one render would drop the first.
   */
  setProviderConfig: (
    providerId: string,
    patch: RowPatch<UserProviderSettings>,
    scope?: CustomProviderMutationScope
  ) => Promise<void>
  /** Cognia-compatible alias for `setProviderConfig`. */
  updateProviderSettings: (
    providerId: string,
    patch: RowPatch<UserProviderSettings>,
    scope?: CustomProviderMutationScope
  ) => Promise<void>
  /**
   * Add a custom provider, or replace the whole row that has its id. To change
   * a stored one use {@link updateCustomProvider}, which merges.
   */
  upsertCustomProvider: (
    provider: CustomProviderSettings,
    scope?: CustomProviderMutationScope
  ) => Promise<void>
  /**
   * Add a new custom provider (returns its id). `id` is generated when missing;
   * every other field is stored as given.
   */
  addCustomProvider: (
    provider: Partial<CustomProviderSettings> &
      Pick<
        CustomProviderSettings,
        "customName" | "baseURL" | "apiKey" | "apiProtocol" | "customModels"
      >,
    scope?: CustomProviderMutationScope
  ) => Promise<string>
  /**
   * Merge a patch into a custom provider's row, like {@link setProviderConfig}.
   * Nothing is written when the provider was removed in the meantime.
   */
  updateCustomProvider: (
    providerId: string,
    patch: RowPatch<CustomProviderSettings>
  ) => Promise<void>
  /** Remove a custom provider and every setting that names it. */
  removeCustomProvider: (providerId: string) => Promise<void>
  /** Take over the provider rows of a file, all of them in one write. */
  importProviders: (data: ProviderExportData, resolution: ImportResolution) => Promise<void>
  /**
   * Resolves once every provider edit made so far is stored and visible here.
   * A field commits when it loses focus, so a click that acts on the row can
   * arrive before the edit it follows.
   */
  providerEditsSettled: () => Promise<void>
  setProviderUIPreferences: (patch: Partial<ProviderUIPreferences>) => Promise<void>
  dismissProviderOnboarding: () => Promise<void>
  /**
   * Record which onboarding step the user is on, so a relaunch mid-flow
   * resumes there instead of restarting. Never sets a terminal stamp.
   */
  advanceOnboarding: (step: OnboardingStepId, mode?: OnboardingMode) => Promise<void>
  /** Mark onboarding finished — the user reached a first real output. */
  completeOnboarding: () => Promise<void>
  /**
   * Mark onboarding abandoned, recording *why* so the residual "finish setup"
   * bar can name what is still missing. `lastStep` is kept so re-entry from
   * Settings resumes where they left off.
   */
  skipOnboarding: (path: OnboardingPath, lastStep: OnboardingStepId) => Promise<void>
  /** Persist the user closing the residual "finish setup" bar for good. */
  dismissOnboardingFinishBar: () => Promise<void>
  /** Persist the starter card / character the user onboarded with. */
  setOnboardingProfile: (patch: Partial<OnboardingProfile>) => Promise<void>
  /** Cognia-compatible alias for `setProviderConfig` (unscoped). */
  setProviderSettings: (providerId: string, patch: Partial<UserProviderSettings>) => Promise<void>

  // ---------------------------------------------------------------------------
  // Appearance: wallpapers, background, custom CSS, VSCode imports.
  // Flat-projected for cheap component subscription.
  // ---------------------------------------------------------------------------

  background: BackgroundSettings
  lockScreen: LockScreenSettings
  wallpapers: Wallpaper[]
  customCss: string
  customCssEnabled: boolean
  /** User-CSS injection scope ("app" = wrapped in @scope (#app), "global" = document-wide). */
  customCssScope: CustomCssScope
  /** Monaco/Canvas editor theme linking. */
  monacoLink: MonacoLinkSettings
  /** Automatic light/dark switching (system / schedule / sunset). */
  autoMode: AutoModeSettings
  importedVscodeThemes: ImportedThemeRecord[]

  setBackground: (patch: Partial<BackgroundSettings>) => Promise<void>
  setLockScreen: (patch: Partial<LockScreenSettings>) => Promise<void>
  addWallpaper: (wallpaper: Wallpaper) => Promise<void>
  updateWallpaper: (id: string, patch: Partial<Wallpaper>) => Promise<void>
  deleteWallpaper: (id: string) => Promise<void>
  setActiveWallpaper: (id: string | null) => Promise<void>
  setCustomCss: (css: string) => Promise<void>
  setCustomCssEnabled: (enabled: boolean) => Promise<void>
  /** Set the plugin security posture (strict | balanced). Persisted. */
  setPluginSecurityPosture: (posture: "strict" | "balanced") => Promise<void>
  addImportedTheme: (record: ImportedThemeRecord) => Promise<void>
  removeImportedTheme: (customThemeId: string) => Promise<void>
}

const DEFAULTS: AppSettings = {
  id: "singleton",
  settingsIconStyle: "anime",
  permissionMode: "default",
  alwaysAllowTools: [],
  builtinTools: { ...DEFAULT_BUILTIN_TOOLS },
  updates: { ...DEFAULT_UPDATE_SETTINGS },
  webReader: freshInstallWebReader(),
  // Canvas-executed code is confined by default (ADR-0028); independently
  // overridable from Settings → Sandbox.
  canvasCodeSandboxEnabled: true,
}

/**
 * Both of these used to be `console.warn` and nothing else, which made their
 * user-visible consequences invisible:
 *
 *  - a proxy that failed to reach the Rust side means outgoing requests are
 *    silently NOT going through the proxy the user configured — a privacy
 *    consequence, not a cosmetic one;
 *  - a sidecar that failed to restart keeps serving the OLD environment, so a
 *    just-changed API key or base URL appears to have had no effect.
 *
 * They stay non-throwing (both are fire-and-forget side effects of a save that
 * already succeeded) but now raise a diagnostic that reaches the notification
 * center.
 */
// Proxy/sidecar restart failures describe Host configuration, never run output.
function reportProxyFailure(err: unknown): void {
  dispatchDiagnostic(
    createDiagnostic("proxyApplyFailed", {
      source: "settings",
      message: err instanceof Error ? err.message : String(err),
    }),
    undefined,
    explicitHostPersonalSinkContext("background-service")
  )
}

function reportSidecarRestartFailure(err: unknown): void {
  dispatchDiagnostic(
    createDiagnostic("sidecarUnreachable", {
      source: "settings",
      message: err instanceof Error ? err.message : String(err),
    }),
    undefined,
    explicitHostPersonalSinkContext("background-service")
  )
}

/** Hand the Host one connection whole: a key never waits beside another's address. */
async function pushAnthropicConnection(connection: AnthropicConnection | null): Promise<void> {
  await setProviderEnv(
    connection?.apiKey ?? null,
    connection?.baseURL ?? null,
    connection?.customHeaders ?? {}
  )
}

// `claude_set_provider_env` only mutates the sidecar's in-memory env state —
// the running subprocess still has to be restarted for the Anthropic SDK to
// pick up a new ANTHROPIC_API_KEY/ANTHROPIC_BASE_URL (it reads env once, at
// spawn time). Editing the field in Settings fires `setProviderConfig` on
// every keystroke, so restart immediately would kill in-flight turns —
// coalesce rapid edits into a single restart after the user stops typing.
const ANTHROPIC_ENV_RESTART_DEBOUNCE_MS = 800
let anthropicEnvRestartTimer: ReturnType<typeof setTimeout> | null = null

function scheduleAnthropicSidecarRestart() {
  cancelAnthropicSidecarRestart()
  anthropicEnvRestartTimer = setTimeout(() => {
    anthropicEnvRestartTimer = null
    restartSidecar().catch((err) => {
      settingsLog.warn("Restarting sidecar after settings change failed.", { error: err })
      reportSidecarRestartFailure(err)
    })
  }, ANTHROPIC_ENV_RESTART_DEBOUNCE_MS)
}

/** For a restart done at once, which makes the waiting one redundant. */
function cancelAnthropicSidecarRestart() {
  if (anthropicEnvRestartTimer) {
    clearTimeout(anthropicEnvRestartTimer)
    anthropicEnvRestartTimer = null
  }
}

/**
 * What a stored row needs changed when it is loaded, or null: corrupted
 * appearance fields, orphaned or duplicate theme imports, and a relay that a
 * later edit of the Anthropic provider replaced. None of it loses what the user
 * chose. The tier aliases are not among them: every window loads settings, and
 * only one that runs the routing runtime can tell which providers are ready
 * (`installRoutingRuntime`).
 */
function repairsOf(row: AppSettings): Partial<Omit<AppSettings, "id">> | null {
  const { settings: sanitized, repairedKeys } = sanitizeAppearanceSettingsRow(row)
  const repaired = repairImportedVscodeThemes(sanitized)
  const patch: Partial<Omit<AppSettings, "id">> = {}
  for (const key of repairedKeys) patch[key] = sanitized[key] as never
  if (repaired.importedVscodeThemes !== sanitized.importedVscodeThemes) {
    patch.importedVscodeThemes = repaired.importedVscodeThemes
  }
  if (isCcswitchRelayReplaced(row)) Object.assign(patch, withoutCcswitchRelay(row))
  return Object.keys(patch).length > 0 ? patch : null
}

/**
 * Repair the `importedVscodeThemes` list on load:
 *
 *  1. Drop orphan records whose `customThemeId` no longer exists in
 *     `customThemes` — those are leftovers from the historical
 *     saveSettings race that committed an import row but lost the
 *     companion theme row.
 *  2. Collapse multiple records with the same `sourceKey` to the most
 *     recently imported one — re-imports of the same VSIX entry used
 *     to produce N copies in History.
 *
 * Returns the same `AppSettings` object when nothing needed repair, so
 * the caller can short-circuit the persist.
 */
export function repairImportedVscodeThemes(s: AppSettings): AppSettings {
  const records = Array.isArray(s.importedVscodeThemes) ? s.importedVscodeThemes : []
  if (records.length === 0) return s
  const themes = Array.isArray(s.customThemes) ? s.customThemes : []
  const themeIds = new Set(themes.filter((c) => c && typeof c.id === "string").map((c) => c.id))

  // First pass: drop orphans. A record without a matching CustomTheme
  // has nothing to render in the preset grid and confuses both the
  // History list (no swatch / no activate target) and `resolveActiveThemeColors`
  // (active id resolves to no row).
  const live = records.filter((r) => themeIds.has(r.customThemeId))

  // Second pass: collapse duplicate sourceKeys to the newest entry.
  // Records without sourceKey are pre-fix rows — keep them as-is so
  // we don't fold together genuinely distinct sources that happen to
  // share a name.
  const bySourceKey = new Map<string, ImportedThemeRecord>()
  const noSourceKey: ImportedThemeRecord[] = []
  for (const r of live) {
    if (!r.sourceKey) {
      noSourceKey.push(r)
      continue
    }
    const existing = bySourceKey.get(r.sourceKey)
    if (!existing || (r.importedAt ?? 0) > (existing.importedAt ?? 0)) {
      bySourceKey.set(r.sourceKey, r)
    }
  }
  const repaired: ImportedThemeRecord[] = [...noSourceKey, ...bySourceKey.values()]

  if (repaired.length === records.length) return s
  return { ...s, importedVscodeThemes: repaired }
}

/** Get the current `searchProviders` map, falling back to defaults. */
function getProvidersMap(
  s: AppSettings | null
): Record<SearchProviderType, SearchProviderSettings> {
  return s?.searchProviders ?? { ...DEFAULT_SEARCH_PROVIDER_SETTINGS }
}

function effectiveWebReader(settings: AppSettings): WebReaderSettingsV1 {
  return normalizeWebReaderSettings(settings.webReader).effective
}

interface FlatPluginFields {
  theme: AppTheme
  colorTheme: ColorThemePreset
  language: AppLanguage
  customThemes: CustomTheme[]
  activeCustomThemeId: string | null
  activePluginThemeId: string | null
  darkModeTheme: ThemeChoice | null
  accentColor: string | null
  defaultProvider: string
  providerSettings: Record<string, UserProviderSettings>
  customProviders: CustomProviderSettings[]
  providerUIPreferences: ProviderUIPreferences
  providerOnboardingDismissed: boolean
  background: BackgroundSettings
  lockScreen: LockScreenSettings
  wallpapers: Wallpaper[]
  customCss: string
  customCssEnabled: boolean
  customCssScope: CustomCssScope
  monacoLink: MonacoLinkSettings
  autoMode: AutoModeSettings
  importedVscodeThemes: ImportedThemeRecord[]
}

const DEFAULT_PROVIDER_UI_PREFERENCES: ProviderUIPreferences = {
  statusFilter: "all",
  sortBy: "name",
}

function createMemoizedDefaultMerge<T extends object>(defaults: T) {
  let lastInput: Partial<T> | undefined | null = null
  let lastOutput: T = { ...defaults }
  return (input: Partial<T> | undefined): T => {
    if (input === lastInput) return lastOutput
    lastInput = input
    lastOutput = input ? { ...defaults, ...input } : { ...defaults }
    return lastOutput
  }
}

const mergeProviderUiPrefs = createMemoizedDefaultMerge(DEFAULT_PROVIDER_UI_PREFERENCES)
const mergeBackground = createMemoizedDefaultMerge(DEFAULT_BACKGROUND_SETTINGS)
const mergeLockScreen = createMemoizedDefaultMerge(DEFAULT_LOCK_SCREEN)
const mergeMonacoLink = createMemoizedDefaultMerge(DEFAULT_MONACO_LINK)
const mergeAutoMode = createMemoizedDefaultMerge(DEFAULT_AUTOMODE)

const EMPTY_CUSTOM_THEMES: CustomTheme[] = []
const EMPTY_PROVIDER_SETTINGS: Record<string, UserProviderSettings> = {}
const EMPTY_CUSTOM_PROVIDERS: CustomProviderSettings[] = []
const EMPTY_WALLPAPERS: Wallpaper[] = []
const EMPTY_IMPORTED_THEMES: ImportedThemeRecord[] = []

/**
 * Project the plugin-facing flat fields out of an `AppSettings` blob.
 * Called from every place that updates `state.settings` so plugin code
 * reading the flat fields always sees the latest values without allocating
 * fresh default-merged objects when a sub-slice reference did not move.
 */
function deriveFlatPluginFields(s: AppSettings | null): FlatPluginFields {
  return {
    theme: s?.theme ?? "system",
    colorTheme: s?.colorTheme ?? "default",
    language: s?.language ?? "en",
    customThemes: Array.isArray(s?.customThemes) ? s.customThemes : EMPTY_CUSTOM_THEMES,
    activeCustomThemeId: s?.activeCustomThemeId ?? null,
    activePluginThemeId: s?.activePluginThemeId ?? null,
    darkModeTheme: s?.darkModeTheme ?? null,
    accentColor: s?.accentColor ?? null,
    defaultProvider: s?.defaultProvider ?? "",
    providerSettings: s?.providerSettings ?? EMPTY_PROVIDER_SETTINGS,
    customProviders: s?.customProviders ?? EMPTY_CUSTOM_PROVIDERS,
    providerUIPreferences: mergeProviderUiPrefs(s?.providerUIPreferences),
    providerOnboardingDismissed: s?.providerOnboardingDismissed ?? false,
    background: mergeBackground(s?.background),
    lockScreen: mergeLockScreen(s?.lockScreen),
    wallpapers: Array.isArray(s?.wallpapers) ? s.wallpapers : EMPTY_WALLPAPERS,
    customCss: typeof s?.customCss === "string" ? s.customCss : "",
    customCssEnabled: Boolean(s?.customCssEnabled),
    customCssScope: s?.customCssScope === "global" ? "global" : "app",
    monacoLink: mergeMonacoLink(s?.monacoLink),
    autoMode: mergeAutoMode(s?.autoMode),
    importedVscodeThemes: Array.isArray(s?.importedVscodeThemes)
      ? s.importedVscodeThemes
      : EMPTY_IMPORTED_THEMES,
  }
}

/**
 * Resolve the skill bundle mirror toggles with defaults applied. The
 * canonical `<appData>/cognia/skills/<id>/` write is always on; only the
 * `~/.claude/skills/` and `~/.agents/skills/` mirrors are user-toggleable.
 * Exported as a pure helper so the sync layer can call it without
 * subscribing to the store (the sync layer runs from non-React contexts).
 */
// Re-export the pure skill-panel-prefs resolver (and its types) so components
// and the non-React sync/injection layers can import them from the settings
// store alongside `resolveSkillBundleMirrors` — matching the existing pattern.
export { resolveSkillPanelPrefs }
export type { SkillPanelPrefs, PartialSkillPanelPrefs, PartialLastSkillView }

export function resolveSkillBundleMirrors(settings: AppSettings | null | undefined): {
  claude: boolean
  codex: boolean
} {
  const raw = settings?.skillBundleMirrors
  return {
    claude: raw?.claude ?? true,
    codex: raw?.codex ?? true,
  }
}

/** The database a refresh read from is no longer the active one. */
class SettingsDatabaseChangedError extends Error {
  constructor() {
    super("settings database changed")
    this.name = "SettingsDatabaseChangedError"
  }
}

let settingsGeneration = 0
let providerMutationQueue: Promise<unknown> = Promise.resolve()

/** Optional account-bound persistence for native-only connection references. */
type CustomProviderMutationScope = NonNullable<
  NonNullable<Parameters<typeof saveSettings>[1]>["scope"]
>

/**
 * Save one provider edit after the ones asked for before it, then run what
 * follows from it. The edit belongs to the account that was active when it was
 * asked for: an account switch waits for the save, and a save or a follow-up
 * whose turn comes after a switch is refused. `save` calls `saveSettings`
 * without awaiting anything after `assertActive`.
 */
function enqueueProviderMutation(
  save: (assertActive: () => void) => Promise<AppSettings>,
  follow: (saved: AppSettings, current: () => boolean) => void | Promise<void>
): Promise<void> {
  const { assertActive, isActive } = captureDatabaseScope()
  const generation = settingsGeneration
  const current = () => generation === settingsGeneration && isActive()
  const saved = holdAccountSwitchUntil(
    providerMutationQueue.then(async () => {
      assertActive()
      const settings = await save(assertActive)
      assertActive()
      return settings
    })
  )
  const next = saved.then((settings) => {
    if (current()) return follow(settings, current)
  })
  providerMutationQueue = next.catch(() => undefined)
  return next
}

/**
 * The retrieval models are picked from the same providers and aliases but live
 * in a row of their own. The provider edit is stored by the time this runs, so
 * a failure here must not report it as lost.
 */
async function clearRetrievalModels(
  lost: Parameters<RetrievalRuntimePort["clearModels"]>[0],
  assertActive: () => void
): Promise<void> {
  try {
    const { loadPort } = await import("@/lib/modules/ports")
    const retrieval = await loadPort("retrieval-runtime")
    assertActive()
    await retrieval?.clearModels(lost)
  } catch (error) {
    settingsLog.warn("Clearing the retrieval models failed.", { error })
  }
}

export const useSettingsStore = create<SettingsState>((rawSet, get, api) => {
  const initialFlat = deriveFlatPluginFields(null)
  let currentFlat: FlatPluginFields = initialFlat
  // Intercept every state update: if the update modifies `settings`, also
  // re-derive the plugin-facing flat fields. This keeps the two views
  // (nested AppSettings + plugin-flat fields) in lockstep without
  // touching the 30+ existing call sites that only know about
  // `set({ settings: next })`.
  //
  // A save resolves with a wholly fresh row, and deriving a flat field merges
  // defaults into a fresh object. Whatever kept its value keeps its identity
  // here, at every level, so saving one thing re-renders only its readers (one
  // theme write used to re-mint the wallpaper's blob URL and flash the page).
  type SetArg = Partial<SettingsState> | ((state: SettingsState) => Partial<SettingsState>)
  const set = (updater: SetArg, replace?: boolean) => {
    rawSet(
      (state) => {
        const partial =
          typeof updater === "function"
            ? (updater as (s: SettingsState) => Partial<SettingsState>)(state)
            : updater
        // Preserve Zustand's `Object.is` bailout when an updater returns the
        // unchanged state object (which always carries `"settings"`).
        if (partial === state) return state
        if (partial && Object.prototype.hasOwnProperty.call(partial, "settings")) {
          const settings = shareUnchanged(state.settings, partial.settings ?? null)
          currentFlat = shareUnchanged(currentFlat, deriveFlatPluginFields(settings))
          // The derived fields first: a flat field the same update names itself
          // (a test or story seeding a specific state) keeps the value it was given.
          return { ...currentFlat, ...partial, settings } as Partial<SettingsState>
        }
        return partial
      },
      replace as false | undefined
    )
  }
  // The same interception for writes from outside the store
  // (`useSettingsStore.setState({ settings })`, as the updater, the
  // subscription lifecycle and the Claude Code runtime card do). Those went
  // straight to the raw setter, so the nested settings changed while every
  // derived field (palette, accent colour, custom themes) kept the old value.
  api.setState = set as typeof api.setState

  /**
   * Persist an optimistic patch in the background and monotonically advance
   * `updatedAt` on `state.settings` (only while on the same database) so
   * `followStoredSettings` does not read the row back from Dexie.
   */
  const persistOptimistic = (
    patch: Partial<Omit<AppSettings, "id">>,
    warnMessage: string
  ): void => {
    let originDb: CogniaDB | null = null
    try {
      originDb = getDb()
    } catch {
      originDb = null
    }
    void saveSettings(patch)
      .then((persisted) => {
        const committedAt = persisted?.updatedAt
        if (typeof committedAt !== "number") return
        if (originDb !== null) {
          try {
            if (getDb() !== originDb) return
          } catch {
            return
          }
        }
        set((state) => {
          if (!state.settings) return state
          const currentAt = state.settings.updatedAt ?? -Infinity
          if (committedAt <= currentAt) return state
          return { settings: { ...state.settings, updatedAt: committedAt } }
        })
      })
      .catch((err) => settingsLog.warn(warnMessage, { error: err }))
  }

  const applyThemePatch = (patch: ThemePointerPatch): void => {
    set({ settings: { ...(get().settings ?? DEFAULTS), ...patch } })
    persistOptimistic(patch, "Persisting the chosen theme failed.")
    emitSystemBusEvent(SystemEvents.THEME_CHANGED, patch)
  }

  const setSelfInvokeTool = async (
    key: keyof NonNullable<AppSettings["selfInvokeTools"]>,
    enabled: boolean
  ): Promise<void> => {
    const next = await saveSettings(({ selfInvokeTools }) => ({
      selfInvokeTools: { ...selfInvokeTools, [key]: enabled },
    }))
    set({ settings: next })
  }

  /**
   * Save one edit of a provider or of the aliases over them. It is worked out in the save queue from the row as
   * it is then (`lib/settings/provider-mutations.ts`), never from this store's
   * copy, and the provider queue keeps the Anthropic env push behind the edit
   * it belongs to.
   */
  const editProviders = (
    edit: (
      current: AppSettings,
      mutations: typeof import("@/lib/settings/provider-mutations")
    ) => SettingsEdit | null,
    options?: NonNullable<Parameters<typeof saveSettings>[1]>
  ): Promise<void> => {
    let connectionBefore: AnthropicConnection | null = null
    let before: AppSettings | undefined
    return enqueueProviderMutation(
      async (assertActive) => {
        options?.scope?.assertActive()
        const mutations = await import("@/lib/settings/provider-mutations")
        const editRow = (current: AppSettings) => {
          before = current
          connectionBefore = anthropicHostConnection(current)
          return edit(current, mutations)
        }
        assertActive()
        const next = await (options ? saveSettings(editRow, options) : saveSettings(editRow))
        options?.scope?.assertActive()
        const lost = before && mutations.lostModelChoices(before, next)
        if (lost) await clearRetrievalModels(lost, assertActive)
        return next
      },
      async (next, current) => {
        set({ settings: next })

        const connection = anthropicHostConnection(next)
        if (!isTauri() || JSON.stringify(connection) === JSON.stringify(connectionBefore)) return
        const keyWithdrawn = !!connectionBefore && connection?.apiKey !== connectionBefore.apiKey
        try {
          await pushAnthropicConnection(connection)
          if (!current()) return
          // A process started with a key the user took back must not outlive it.
          if (next.defaultProvider === "anthropic" || keyWithdrawn) {
            scheduleAnthropicSidecarRestart()
          }
        } catch (err) {
          settingsLog.warn("Updating provider environment failed.", { error: err })
        }
      }
    )
  }

  return {
    settings: null,
    loaded: false,
    loadFailed: false,
    loadError: null,
    ...initialFlat,

    load: async () => {
      if (get().loaded) return
      const generation = settingsGeneration
      const current = () => generation === settingsGeneration
      try {
        // An account can be switched while this runs; the profiles derived
        // from this row belong to the database it was read from.
        const db = getDb()
        const { assertActive } = captureDatabaseScope()
        const raw = await getSettings()
        if (!current()) return
        assertActive()
        // Repairs, not edits: the user never asked for them, so a paired client
        // must not replay them onto its host (dropping an orphaned imported
        // theme locally should not delete it on the desktop). Worked out again
        // in the save, on the row as it is then: another window may have edited
        // an alias since. The store keeps the row the save stored, its
        // `updatedAt` included, or the row follower would read it back as
        // someone else's change.
        const s = repairsOf(raw) ? await saveSettings(repairsOf, { mirrorToHost: false }) : raw
        if (!current()) return
        assertActive()
        const controlsNativeHost = !isSecondaryOverlayRole(getWindowRole())
        set({ settings: s, loaded: true, loadFailed: false, loadError: null })
        // The derived Provider Profile Store is per database and is otherwise
        // only refreshed by a provider-touching save. Reconcile it once per
        // load so a database activated for another account/target never runs
        // with an empty projection of settings it already holds.
        if (controlsNativeHost) {
          try {
            const { syncProviderProfilesFromSettings } =
              await import("@/lib/settings/provider-profile-sync")
            if (!current()) return
            await syncProviderProfilesFromSettings(s, db)
          } catch (err) {
            // A re-derivable projection; the next provider save retries it.
            settingsLog.warn("Syncing provider profiles failed.", { error: err })
          }
        }
        // Give the Rust process this account's Anthropic connection, or none, so
        // what an account opened before left there does not serve this one.
        if (!current()) return
        if (controlsNativeHost && isTauri()) {
          try {
            await pushAnthropicConnection(anthropicHostConnection(s))
          } catch (err) {
            settingsLog.warn("Updating provider environment failed.", { error: err })
          }
        }
        // Mirror the persisted network proxy config into the Rust
        // `proxy_config::current()` slot so reqwest clients honour it from
        // the very first outbound request. Lazy-import so the network-proxy
        // store doesn't cycle through this file.
        if (!controlsNativeHost || !current()) return
        try {
          const { applyProxyToRust, maybeAutoDetectProxy } = await import("@/stores/network-proxy")
          if (!current()) return
          // An absent row is still an explicit Off policy. Native outbound
          // traffic stays Uninitialized until this acknowledgement arrives,
          // preventing boot-time requests from racing ahead as direct calls.
          const refusal = await applyProxyToRust(s.networkProxy).then(
            () => null,
            (error: unknown) => ({ error })
          )
          if (!current()) return
          // Fire-and-forget: when mode is `auto`, re-probe local proxies and
          // adopt the current port without blocking boot. That also repairs an
          // automatic endpoint the native side has just refused.
          void maybeAutoDetectProxy().then((adopted) => {
            // Outgoing requests are now blocked rather than silently bypassing
            // the policy. Surface the failure so the user can repair settings.
            if (current() && refusal && !adopted) reportProxyFailure(refusal.error)
          })
          if (refusal) {
            settingsLog.warn("Applying network proxy settings to Rust host failed.", refusal)
          }
        } catch (err) {
          if (!current()) return
          settingsLog.warn("Applying network proxy settings to Rust host failed.", { error: err })
          reportProxyFailure(err)
        }
      } catch (err) {
        if (!current()) return
        // The row belongs to an account that is no longer open. Read the one
        // that is.
        if (err instanceof DatabaseScopeChangedError) return get().load()
        // Falling back to DEFAULTS keeps the app usable, but running the whole
        // session on defaults without telling anyone is how a user loses an
        // afternoon wondering where their provider went. Record the failure so
        // `SettingsLoadFailedBanner` can say so and offer a retry.
        settingsLog.error("Loading persisted settings failed.", err)
        set({
          settings: { ...DEFAULTS, ...readBootLocalePreference() },
          loaded: true,
          loadFailed: true,
          loadError: err instanceof Error ? err.message : String(err),
        })
      }
    },

    retryLoad: async () => {
      // `load()` early-returns on `loaded`, so clear both flags first.
      set({ loaded: false, loadFailed: false, loadError: null })
      await get().load()
    },

    refreshFromDatabase: async (db) => {
      if (!get().loaded || get().loadFailed) return
      const assertActive = () => {
        if (getDb() !== db) throw new SettingsDatabaseChangedError()
      }
      try {
        const raw = await getSettings({ db, assertActive })
        assertActive()
        if (!get().loaded || get().loadFailed) return
        const settings = sanitizeAppearanceSettingsRow(raw).settings
        set({ settings })
      } catch (err) {
        if (err instanceof SettingsDatabaseChangedError) return
        settingsLog.warn("Refreshing settings from storage failed.", { error: err })
      }
    },

    save: async (input) => {
      let written: SettingsEdit = {}
      const prepare = (patch: SettingsEdit, current: AppSettings | null): SettingsEdit => {
        const normalizedPatch = { ...patch }
        // A reset or an imported profile covers whole sections. The aliases in
        // them are not this device's to change while a paired Host owns them.
        if ("modelMappings" in normalizedPatch && aliasesFollowHost(current)) {
          delete normalizedPatch.modelMappings
        }
        // Keep canonical `motion.reduce` and legacy `reduceMotion` in lock-step
        // so every writer (mobile preferences, appearance a11y, desktop menus)
        // produces one consistent reduced-motion preference.
        if (normalizedPatch.motion !== undefined && normalizedPatch.reduceMotion === undefined) {
          normalizedPatch.reduceMotion = Boolean(normalizedPatch.motion.reduce)
        } else if (
          normalizedPatch.reduceMotion !== undefined &&
          normalizedPatch.motion === undefined
        ) {
          normalizedPatch.motion = {
            ...DEFAULT_MOTION,
            ...(current?.motion ?? {}),
            reduce: Boolean(normalizedPatch.reduceMotion),
          }
        }
        // Record a device-local manual override snooze when the user explicitly
        // changes `theme` while auto-mode is enabled; clear it when the user
        // changes auto-mode configuration directly.
        if (normalizedPatch.autoMode !== undefined) {
          clearLocalAutoModeManualOverride()
        } else if (normalizedPatch.theme !== undefined && current?.autoMode?.enabled === true) {
          recordLocalAutoModeManualOverride()
        }
        written = normalizedPatch
        return normalizedPatch
      }
      const next = await saveSettings(
        typeof input === "function"
          ? (current) => prepare(input(current), current)
          : prepare(input, get().settings)
      )
      set({ settings: next })
      // If the patch touched `networkProxy`, push the new config into the
      // Rust process so reqwest clients see the change before the next
      // outbound call. Other patches don't need this hop.
      if (written.networkProxy !== undefined) {
        try {
          const { applyProxyToRust } = await import("@/stores/network-proxy")
          await applyProxyToRust(next.networkProxy)
        } catch (err) {
          settingsLog.warn("Applying network proxy settings to Rust host failed.", { error: err })
          reportProxyFailure(err)
        }
      }
    },

    saveUpdateSettings: async (patch) => {
      // Merge inside the database write queue. The coordinator can persist
      // a rollout bucket or snapshots while a settings screen is open.
      const next = await saveSettings((current) => {
        const updates = { ...DEFAULT_UPDATE_SETTINGS, ...current.updates }
        const updateCenter = { ...DEFAULT_UPDATE_CENTER_SETTINGS, ...current.updateCenter }
        if ("updateCenter" in patch) {
          const { backgroundDownloadDesktop } = patch.updateCenter
          return {
            updateCenter: { ...updateCenter, ...patch.updateCenter },
            ...(backgroundDownloadDesktop !== undefined && {
              updates: { ...updates, autoDownload: backgroundDownloadDesktop },
            }),
          }
        }
        return {
          updates: { ...updates, ...patch },
          ...(patch.autoDownload !== undefined && {
            updateCenter: { ...updateCenter, backgroundDownloadDesktop: patch.autoDownload },
          }),
        }
      })
      set({ settings: next })
    },

    resetSettings: async (keys) => {
      const { assertActive } = captureDatabaseScope()
      // Withdraw local behavior telemetry synchronously before any async import
      // or Dexie write whenever this reset touches telemetry consent (audit F01).
      const resetsTelemetry =
        !keys ||
        keys.length === 0 ||
        keys.includes("behaviorTelemetry") ||
        keys.includes("telemetryEnabled")
      if (resetsTelemetry) {
        saveBehaviorTelemetrySettings({
          ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
          destinations: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.destinations },
          categories: { ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS.categories },
        })
      }

      const [{ buildResetPatch }, { globalResetKeys }] = await Promise.all([
        import("@/lib/settings/profile-transfer"),
        import("@/lib/settings/section-keys"),
      ])
      assertActive()
      // A section's reset takes its keys; "Reset all" resets every preference
      // key and keeps the credentials its confirmation promises to keep.
      const patch =
        keys && keys.length > 0
          ? buildResetPatch(keys)
          : buildResetPatch(globalResetKeys(), { keepCredentialsOf: get().settings })
      // Single-key reset of legacy `telemetryEnabled` also keeps canonical
      // `behaviorTelemetry.enabled` disabled in lock-step.
      if (patch.telemetryEnabled === false && !patch.behaviorTelemetry) {
        patch.behaviorTelemetry = {
          ...getBehaviorTelemetrySettings(),
          enabled: false,
        }
      }
      await get().save(patch)
    },

    toggleAlwaysAllow: async (toolName, allow) => {
      if (allow) await addAlwaysAllow(toolName)
      else await removeAlwaysAllow(toolName)
      const s = await getSettings()
      set({ settings: s })
    },

    setBuiltinToolEnabled: async (category, enabled) => {
      const next = await saveSettings((cur) => ({
        builtinTools: { ...DEFAULT_BUILTIN_TOOLS, ...cur.builtinTools, [category]: enabled },
      }))
      set({ settings: next })
    },

    setWebToolsEnabled: async (enabled) => {
      const next = await saveSettings((cur) => ({
        webTools: { ...cur.webTools, enabled },
      }))
      set({ settings: next })
    },

    setCliBridgeAutoSync: async (enabled) => {
      const next = await saveSettings((cur) => ({
        cliBridge: { ...cur.cliBridge, autoSync: enabled },
      }))
      set({ settings: next })
    },

    setWebToolsPreferCognia: async (preferCognia) => {
      const next = await saveSettings((cur) => ({
        webTools: { ...cur.webTools, enabled: cur.webTools?.enabled ?? true, preferCognia },
      }))
      set({ settings: next })
    },

    setWebToolsPreferCogniaSearch: async (preferCogniaSearch) => {
      const next = await saveSettings((cur) => ({
        webTools: { ...cur.webTools, enabled: cur.webTools?.enabled ?? true, preferCogniaSearch },
      }))
      set({ settings: next })
    },

    setWebToolsPreferCogniaFetch: async (preferCogniaFetch) => {
      const next = await saveSettings((cur) => ({
        webTools: { ...cur.webTools, enabled: cur.webTools?.enabled ?? true, preferCogniaFetch },
      }))
      set({ settings: next })
    },

    setWebReader: async (profile) => {
      const next = await saveSettings((cur) => ({
        webReader: normalizeWebReaderSettings({
          ...effectiveWebReader(cur),
          ...profile,
        }).effective,
      }))
      set({ settings: next })
    },

    setWebReaderEntry: async (id, patch) => {
      const next = await saveSettings((cur) => {
        const current = effectiveWebReader(cur)
        return {
          webReader: normalizeWebReaderSettings({
            ...current,
            readers: { ...current.readers, [id]: { ...current.readers[id]!, ...patch } },
          }).effective,
        }
      })
      set({ settings: next })
    },

    setWebReaderDistillation: async (distillation) => {
      const next = await saveSettings((cur) => ({
        webReader: normalizeWebReaderSettings({
          ...effectiveWebReader(cur),
          distillation,
        }).effective,
      }))
      set({ settings: next })
    },

    setWebReaderExternalFallback: async (externalFallback) => {
      const next = await saveSettings((cur) => ({
        webReader: normalizeWebReaderSettings({
          ...effectiveWebReader(cur),
          externalFallback,
        }).effective,
      }))
      set({ settings: next })
    },

    setWebReaderDefault: async (defaultReader) => {
      const next = await saveSettings((cur) => ({
        webReader: normalizeWebReaderSettings({
          ...effectiveWebReader(cur),
          defaultReader,
        }).effective,
      }))
      set({ settings: next })
    },

    setWebToolsAllowPrivateHosts: async (allowPrivateHosts) => {
      const next = await saveSettings((cur) => ({
        webTools: {
          enabled: cur.webTools?.enabled ?? true,
          ...cur.webTools,
          allowPrivateHosts,
        },
      }))
      set({ settings: next })
    },

    setWebToolsAlwaysDistill: async (alwaysDistill) => {
      // The legacy switch and the Reader's distillation mode are one setting:
      // reads follow `webReader.distillation`, so the switch writes it too
      // (on ⇒ required; off ⇒ off only when it was required, leaving a chosen
      // best-effort alone).
      const next = await saveSettings((cur) => {
        const reader = effectiveWebReader(cur)
        const distillation = alwaysDistill
          ? "required"
          : reader.distillation === "required"
            ? "off"
            : reader.distillation
        return {
          webTools: {
            enabled: cur.webTools?.enabled ?? true,
            ...cur.webTools,
            alwaysDistill,
          },
          webReader: normalizeWebReaderSettings({ ...reader, distillation }).effective,
        }
      })
      set({ settings: next })
    },

    setSkillToolEnabled: (enabled) => setSelfInvokeTool("skill", enabled),

    setSlashCommandToolEnabled: (enabled) => setSelfInvokeTool("slashCommand", enabled),

    setTeamCollaborationToolEnabled: (enabled) => setSelfInvokeTool("teamCollaboration", enabled),

    setSpawnTaskToolEnabled: (enabled) => setSelfInvokeTool("spawnTask", enabled),

    setSessionMessagingToolEnabled: (enabled) => setSelfInvokeTool("sessionMessaging", enabled),

    setTemplateToolsEnabled: (enabled) => setSelfInvokeTool("templates", enabled),

    setPetToolsEnabled: (enabled) => setSelfInvokeTool("pet", enabled),

    // ---- Built-in agent runtime ----
    setRoutingFallbackEnabled: async (routingFallbackEnabled) => {
      const next = await saveSettings({ routingFallbackEnabled })
      set({ settings: next })
    },

    setSkillBundleMirrors: async (patch) => {
      const cur = get().settings?.skillBundleMirrors ?? { claude: true, codex: true }
      const skillBundleMirrors = {
        claude: patch.claude ?? cur.claude ?? true,
        codex: patch.codex ?? cur.codex ?? true,
      }
      const next = await saveSettings({ skillBundleMirrors })
      set({ settings: next })
    },

    setSkillPanelPrefs: async (patch) => {
      // Merge over the raw stored partial (not the resolved value) so we only
      // persist fields the user has actually touched.
      const cur = get().settings?.skillPanelPrefs ?? {}
      const skillPanelPrefs = { ...cur, ...patch }
      const next = await saveSettings({ skillPanelPrefs })
      set({ settings: next })
    },

    setLastSkillView: async (patch) => {
      const cur = get().settings?.lastSkillView ?? {}
      const lastSkillView = { ...cur, ...patch }
      const next = await saveSettings({ lastSkillView })
      set({ settings: next })
    },

    // ---- Web search ----
    setSearchEnabled: async (searchEnabled) => {
      const next = await saveSettings({ searchEnabled })
      set({ settings: next })
    },
    setSearchMaxResults: async (searchMaxResults) => {
      const next = await saveSettings({ searchMaxResults })
      set({ settings: next })
    },
    setSearchFallbackEnabled: async (searchFallbackEnabled) => {
      const next = await saveSettings({ searchFallbackEnabled })
      set({ settings: next })
    },
    setSearchMaxRetries: async (searchMaxRetries) => {
      // Clamp to a sane range so a runaway value can't stack unbounded retries.
      const clamped = Math.max(0, Math.min(5, Math.round(searchMaxRetries)))
      const next = await saveSettings({ searchMaxRetries: clamped })
      set({ settings: next })
    },
    setDefaultSearchProvider: async (defaultSearchProvider) => {
      const next = await saveSettings({ defaultSearchProvider })
      set({ settings: next })
    },

    setSearchProviderEnabled: async (idOrIds, enabled) => {
      const ids: readonly SearchProviderType[] = Array.isArray(idOrIds)
        ? idOrIds
        : [idOrIds as SearchProviderType]
      if (ids.length === 0) return
      const next = await saveSettings((cur) => {
        const providers = getProvidersMap(cur)
        const updated = { ...providers }
        for (const id of ids) {
          const existing = updated[id] ?? { ...DEFAULT_SEARCH_PROVIDER_SETTINGS[id] }
          updated[id] = { ...existing, enabled }
        }
        const currentDefault = cur.defaultSearchProvider
        const defaultUsable =
          currentDefault &&
          updated[currentDefault]?.enabled &&
          isProviderConfigured(currentDefault, updated[currentDefault])
        const promoted =
          enabled && !defaultUsable
            ? [...ids]
                .filter((id) => updated[id]?.enabled && isProviderConfigured(id, updated[id]))
                .sort((a, b) => (updated[a]?.priority ?? 999) - (updated[b]?.priority ?? 999))[0]
            : undefined
        return {
          searchProviders: updated,
          ...(promoted ? { defaultSearchProvider: promoted } : {}),
        }
      })
      set({ settings: next })
    },

    setSearchProviderApiKey: async (id, apiKey) => {
      const next = await saveSettings((cur) => {
        const providers = getProvidersMap(cur)
        const existing = providers[id] ?? { ...DEFAULT_SEARCH_PROVIDER_SETTINGS[id] }
        return { searchProviders: { ...providers, [id]: { ...existing, apiKey } } }
      })
      set({ settings: next })
    },

    setSearchProviderPriority: async (id, priority) => {
      const next = await saveSettings((cur) => {
        const providers = getProvidersMap(cur)
        const existing = providers[id] ?? { ...DEFAULT_SEARCH_PROVIDER_SETTINGS[id] }
        return { searchProviders: { ...providers, [id]: { ...existing, priority } } }
      })
      set({ settings: next })
    },

    setSearchProviderSettings: async (id, patch) => {
      const next = await saveSettings((cur) => {
        const providers = getProvidersMap(cur)
        const existing = providers[id] ?? { ...DEFAULT_SEARCH_PROVIDER_SETTINGS[id] }
        return { searchProviders: { ...providers, [id]: { ...existing, ...patch } } }
      })
      set({ settings: next })
    },

    // Default options
    setDefaultSearchType: async (defaultSearchType) => {
      const next = await saveSettings({ defaultSearchType })
      set({ settings: next })
    },
    setDefaultSearchDepth: async (defaultSearchDepth) => {
      const next = await saveSettings({ defaultSearchDepth })
      set({ settings: next })
    },
    setDefaultSearchRecency: async (defaultSearchRecency) => {
      const next = await saveSettings({ defaultSearchRecency })
      set({ settings: next })
    },
    setDefaultSearchCountry: async (defaultSearchCountry) => {
      const next = await saveSettings({ defaultSearchCountry })
      set({ settings: next })
    },
    setDefaultSearchLanguage: async (defaultSearchLanguage) => {
      const next = await saveSettings({ defaultSearchLanguage })
      set({ settings: next })
    },
    setDefaultIncludeDomains: async (defaultIncludeDomains) => {
      const next = await saveSettings({ defaultIncludeDomains })
      set({ settings: next })
    },
    setDefaultExcludeDomains: async (defaultExcludeDomains) => {
      const next = await saveSettings({ defaultExcludeDomains })
      set({ settings: next })
    },
    setDefaultIncludeAnswer: async (defaultIncludeAnswer) => {
      const next = await saveSettings({ defaultIncludeAnswer })
      set({ settings: next })
    },
    setDefaultIncludeRawContent: async (defaultIncludeRawContent) => {
      const next = await saveSettings({ defaultIncludeRawContent })
      set({ settings: next })
    },

    // Cache
    setSearchCacheEnabled: async (searchCacheEnabled) => {
      const next = await saveSettings({ searchCacheEnabled })
      set({ settings: next })
    },
    setSearchCacheTTL: async (searchCacheTTL) => {
      const next = await saveSettings({ searchCacheTTL })
      set({ settings: next })
    },
    setSearchCacheMaxEntries: async (searchCacheMaxEntries) => {
      const next = await saveSettings({ searchCacheMaxEntries })
      set({ settings: next })
    },

    // Provider circuit breaker
    setSearchProviderHealthSettings: async (patch) => {
      const searchProviderHealth = normalizeSearchProviderHealthSettings({
        ...get().settings?.searchProviderHealth,
        ...patch,
      })
      // Apply now so the very next search honors it; `configured-search-core`
      // re-pushes the persisted value per call, so the two never drift.
      getProviderHealth().setConfig(searchProviderHealth)
      const next = await saveSettings({ searchProviderHealth })
      set({ settings: next })
    },
    resetSearchProviderHealth: (providerId) => {
      getProviderHealth().reset(providerId)
    },

    // Safety
    setSearchSafeSearchEnabled: async (searchSafeSearchEnabled) => {
      const next = await saveSettings({ searchSafeSearchEnabled })
      set({ settings: next })
    },
    setSearchSafeSearchLevel: async (searchSafeSearchLevel) => {
      const next = await saveSettings({ searchSafeSearchLevel })
      set({ settings: next })
    },

    // Source verification
    setSourceVerificationSettings: async (sourceVerificationSettings) => {
      const next = await saveSettings((cur) => ({
        sourceVerificationSettings: {
          ...cur.sourceVerificationSettings,
          ...sourceVerificationSettings,
        },
      }))
      set({ settings: next })
    },

    // Usage tracking — synchronous in-memory update + best-effort persistence.
    incrementSearchUsage: (providerId, responseTime, success) => {
      const cur = get().settings
      if (!cur) return
      const stats: Record<SearchProviderType, SearchUsageEntry> =
        cur.searchUsageStats ?? createDefaultSearchUsageStats()
      const entry = stats[providerId] ?? createDefaultSearchUsageEntry()
      const nextEntry: SearchUsageEntry = {
        searchCount: entry.searchCount + 1,
        lastUsedAt: Date.now(),
        totalResponseTime: entry.totalResponseTime + responseTime,
        errorCount: entry.errorCount + (success ? 0 : 1),
      }
      const updatedStats = { ...stats, [providerId]: nextEntry }
      set({ settings: { ...cur, searchUsageStats: updatedStats } })
      // Background persist; sync committed updatedAt to skip followStoredSettings re-read.
      persistOptimistic(
        { searchUsageStats: updatedStats },
        "Persisting search usage increment failed."
      )
    },

    resetSearchUsageStats: async () => {
      const next = await saveSettings({ searchUsageStats: createDefaultSearchUsageStats() })
      set({ settings: next })
    },

    // Custom research sources
    addCustomSearchSource: async (source) => {
      const cur = get().settings
      const list = cur?.customSearchSources ?? []
      if (list.some((s) => s.id === source.id)) return
      const next = await saveSettings({ customSearchSources: [...list, source] })
      set({ settings: next })
    },
    removeCustomSearchSource: async (id) => {
      const cur = get().settings
      const list = cur?.customSearchSources ?? []
      const next = await saveSettings({
        customSearchSources: list.filter((s) => s.id !== id),
      })
      set({ settings: next })
    },
    setDefaultSearchSources: async (defaultSearchSources) => {
      const next = await saveSettings({ defaultSearchSources })
      set({ settings: next })
    },

    // ---------------------------------------------------------------------------
    // Plugin-facing setters
    // ---------------------------------------------------------------------------

    setTheme: async (mode) => {
      if (get().settings?.autoMode?.enabled === true) {
        recordLocalAutoModeManualOverride()
      }
      const next = await saveSettings({ theme: mode })
      set({ settings: next })
      emitSystemBusEvent(SystemEvents.THEME_CHANGED, { theme: mode })
    },

    chooseTheme: (choice, slot = "both") =>
      applyThemePatch(pickTheme(deriveFlatPluginFields(get().settings), choice, slot)),

    dropTheme: (gone) => {
      const patch = dropTheme(deriveFlatPluginFields(get().settings), gone)
      if (patch) applyThemePatch(patch)
    },

    refreshSystemLanguage: () => {
      const settings = get().settings
      if (!settings || settings.languageMode !== "system") return
      const preference = resolveLocalePreference(settings)
      if (settings.language !== preference.language) {
        set({ settings: { ...settings, ...preference } })
        emitSystemBusEvent(SystemEvents.SETTINGS_CHANGED, { language: preference.language })
      }
    },

    setLanguage: async (language) => {
      const next = await saveSettings({ language })
      set({ settings: next })
      emitSystemBusEvent(SystemEvents.SETTINGS_CHANGED, { language })
    },

    createCustomTheme: (theme) => {
      const cur = get().settings
      const id = `customtheme_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
      const list = cur?.customThemes ?? []
      const newTheme: CustomTheme = { ...theme, id }
      const updated = [...list, newTheme]
      set({ settings: { ...(cur ?? DEFAULTS), customThemes: updated } })
      persistOptimistic({ customThemes: updated }, "Persisting new custom theme failed.")
      return id
    },

    updateCustomTheme: (id, updates) => {
      const cur = get().settings
      const list = cur?.customThemes ?? []
      const idx = list.findIndex((t) => t.id === id)
      if (idx < 0) return
      const next = [...list]
      next[idx] = { ...next[idx], ...updates, id: next[idx].id }
      set({ settings: { ...(cur ?? DEFAULTS), customThemes: next } })
      persistOptimistic({ customThemes: next }, "Persisting updated custom theme failed.")
    },

    deleteCustomTheme: (id) => {
      const cur = get().settings
      const list = Array.isArray(cur?.customThemes) ? cur.customThemes : []
      const next = list.filter((t) => t.id !== id)
      if (next.length === list.length) return
      const imported = Array.isArray(cur?.importedVscodeThemes) ? cur.importedVscodeThemes : []
      const nextImported = imported.filter((r) => r.customThemeId !== id)
      const patch: Partial<Omit<AppSettings, "id">> = {
        customThemes: next,
        ...dropTheme(deriveFlatPluginFields(cur), { kind: "custom", id }),
        ...(nextImported.length !== imported.length ? { importedVscodeThemes: nextImported } : {}),
      }
      set({
        settings: {
          ...(cur ?? DEFAULTS),
          ...patch,
        },
      })
      persistOptimistic(patch, "Persisting custom theme deletion failed.")
    },

    setAccentColor: async (color) => {
      const next = await saveSettings({ accentColor: color })
      set({ settings: next })
      emitSystemBusEvent(SystemEvents.THEME_CHANGED, { accentColor: color })
    },

    // ---- Alias routing (model mappings / strategy / presets) ----

    setRoutingConfig: async (patch) => {
      const next = await saveSettings(({ routingConfig = DEFAULT_ROUTING_CONFIG }) => ({
        routingConfig: {
          ...routingConfig,
          ...(typeof patch === "function" ? patch(routingConfig) : patch),
        },
      }))
      set({ settings: next })
    },

    upsertModelMapping: (mapping) => {
      // An edited tier is the user's own from now on.
      const stamped = { ...mapping, isDefault: false, updatedAt: Date.now() }
      return editProviders((current, { withoutLostChoices }) => {
        const list = current.modelMappings ?? []
        const problem = aliasNameProblem(stamped, list)
        if (problem) throw new AliasNameError(problem, stamped.alias)
        return withoutLostChoices(current, {
          modelMappings: list.some((m) => m.id === mapping.id)
            ? list.map((m) => (m.id === mapping.id ? stamped : m))
            : [...list, stamped],
        })
      })
    },

    removeModelMapping: (mappingId) =>
      editProviders((current, { withoutLostChoices }) =>
        withoutLostChoices(current, {
          modelMappings: (current.modelMappings ?? []).filter((m) => m.id !== mappingId),
        })
      ),

    refreshTierMappings: async () => {
      const stored = get().settings
      if (!stored || currentTierMappings(stored) === stored.modelMappings) return
      const next = await saveSettings(
        (current) => {
          const modelMappings = currentTierMappings(current)
          return modelMappings === current.modelMappings ? null : { modelMappings }
        },
        { mirrorToHost: false }
      )
      set({ settings: next })
    },

    activateRoutingPreset: async (presetId, mode) => {
      const preset = getBuiltInPreset(presetId)
      if (!preset) return
      await editProviders((cur, { withoutLostChoices }) => {
        const adapted = adaptPresetToProviders(preset, tierRankingInput(cur))
        const existingMappings = cur.modelMappings ?? []
        const existingConfig = cur.routingConfig ?? DEFAULT_ROUTING_CONFIG
        const presets = cur.routingPresets ?? DEFAULT_ROUTING_PRESETS_STATE

        const now = Date.now()
        const stamped: ModelMapping[] = adapted.mappings.map((m, i) => ({
          ...m,
          // Chosen by the user, so later provider changes leave them alone.
          isDefault: false,
          id: `${preset.id}-${m.alias}-${now + i}`,
          createdAt: now,
          updatedAt: now,
        }))

        // Merge = preset aliases replace same-alias mappings, everything else
        // survives. Overwrite = the preset's list wins wholesale.
        const presetAliases = new Set(stamped.map((m) => m.alias.toLowerCase()))
        const mergedMappings =
          mode === "overwrite"
            ? stamped
            : [
                ...existingMappings.filter((m) => !presetAliases.has(m.alias.toLowerCase())),
                ...stamped,
              ]

        return withoutLostChoices(cur, {
          modelMappings: mergedMappings,
          routingConfig: {
            ...existingConfig,
            ...adapted.routingConfig,
            strategy: adapted.strategy,
          },
          routingPresets: {
            ...presets,
            activePresetId: preset.id,
            preActivationSnapshot: {
              strategy: existingConfig.strategy,
              mappings: existingMappings,
              routingConfig: existingConfig,
              timestamp: now,
            },
          },
        })
      })
    },

    revertRoutingPreset: () =>
      editProviders((cur, { withoutLostChoices }) => {
        const presets = cur.routingPresets
        const snapshot = presets?.preActivationSnapshot
        if (!presets || !snapshot) return null
        return withoutLostChoices(cur, {
          modelMappings: snapshot.mappings,
          routingConfig: snapshot.routingConfig,
          routingPresets: { ...presets, activePresetId: null, preActivationSnapshot: null },
        })
      }),

    setDefaultProvider: (providerId) =>
      enqueueProviderMutation(
        async (assertActive) => {
          const { chooseDefaultProvider } = await import("@/lib/settings/provider-mutations")
          assertActive()
          return saveSettings((current) => chooseDefaultProvider(current, providerId))
        },
        async (next, current) => {
          set({ settings: next })
          // `ApiKeyState` (Rust) is an Anthropic-only env slot — only push to it,
          // and only restart the sidecar, when switching TO the Anthropic
          // provider. Every other provider is read fresh per-turn by the ai-sdk
          // dispatch path (`providerCredentials`), so no push/restart is needed
          // and pushing here would silently corrupt the Anthropic env slot.
          if (isTauri() && providerId === "anthropic") {
            try {
              await pushAnthropicConnection(anthropicHostConnection(next))
              if (!current()) return
              await restartSidecar()
              if (current()) cancelAnthropicSidecarRestart()
            } catch (err) {
              settingsLog.warn("Updating provider environment or restarting sidecar failed.", {
                error: err,
              })
            }
          }
        }
      ),

    setProviderConfig: (providerId, patch, scope) =>
      editProviders(
        (current, { patchProvider }) => patchProvider(current, providerId, patch),
        scope && { scope }
      ),

    updateProviderSettings: async (providerId, patch, scope) => {
      // Cognia-compatible alias — components written for Cognia call this.
      await get().setProviderConfig(providerId, patch, scope)
    },

    upsertCustomProvider: (provider, scope) =>
      editProviders(
        (current, { putCustomProvider }) => putCustomProvider(current, provider),
        scope && { scope, mirrorToHost: false }
      ),

    addCustomProvider: async (provider, scope) => {
      scope?.assertActive()
      const id = provider.id || `custom-${Date.now().toString(36)}`
      await get().upsertCustomProvider(
        {
          ...provider,
          id,
          providerId: id,
          isCustom: true,
          name: provider.customName,
          models: provider.customModels,
          enabled: provider.enabled ?? true,
          defaultModel: provider.defaultModel ?? provider.customModels[0] ?? "",
        },
        scope
      )
      scope?.assertActive()
      return id
    },

    updateCustomProvider: (providerId, patch) =>
      editProviders((current, { patchCustomProvider }) =>
        patchCustomProvider(current, providerId, patch)
      ),

    removeCustomProvider: (providerId) =>
      editProviders((current, mutations) => mutations.removeCustomProvider(current, providerId)),

    importProviders: async (data, resolution) => {
      const { assertActive } = captureDatabaseScope()
      const transfer = await import("@/lib/settings/provider-transfer")
      assertActive()
      await editProviders((current) => transfer.importProviders(current, data, resolution))
    },

    providerEditsSettled: () => providerMutationQueue.then(() => undefined),

    setProviderUIPreferences: (patch) =>
      enqueueProviderMutation(
        async () => {
          const merge = (stored: ProviderUIPreferences | undefined): ProviderUIPreferences => ({
            ...DEFAULT_PROVIDER_UI_PREFERENCES,
            ...stored,
            ...patch,
          })
          // Shown before it is stored, and only this block: any other setting can
          // be saved while this write is in flight.
          const before = get().settings?.providerUIPreferences
          set((state) =>
            state.settings
              ? { settings: { ...state.settings, providerUIPreferences: merge(before) } }
              : state
          )
          const shown = get().settings?.providerUIPreferences
          try {
            return await saveSettings(({ providerUIPreferences }) => ({
              providerUIPreferences: merge(providerUIPreferences),
            }))
          } catch (error) {
            set((state) =>
              state.settings && state.settings.providerUIPreferences === shown
                ? { settings: { ...state.settings, providerUIPreferences: before } }
                : state
            )
            throw error
          }
        },
        (next) => set({ settings: next })
      ),

    dismissProviderOnboarding: async () => {
      const next = await saveSettings({ providerOnboardingDismissed: true })
      set({ settings: next })
    },

    advanceOnboarding: async (step, mode) => {
      const cur = get().settings?.onboardingProgress ?? initialOnboardingProgress()
      const next = await saveSettings({
        onboardingProgress: {
          ...cur,
          lastStep: step,
          // Sticky once answered: a resumed setup must not re-ask which path
          // the user chose, and every `advanceOnboarding` after the fork
          // passes the same value anyway. Undefined here means "no new
          // answer", not "forget the old one".
          ...(mode ? { mode } : {}),
        },
      })
      set({ settings: next })
    },

    completeOnboarding: async () => {
      const cur = get().settings?.onboardingProgress ?? initialOnboardingProgress()
      // `lastStep` is dropped on completion: there is nothing left to resume,
      // and leaving it set would make a Settings re-run reopen the final step
      // instead of the flow. An earlier `skippedAt` goes too — the two stamps
      // are mutually exclusive, and a stale skip would keep telling every
      // setup surface that something was left unfinished.
      const { lastStep: _dropped, skippedAt: _skipped, ...rest } = cur
      const next = await saveSettings({
        onboardingProgress: {
          ...rest,
          path: "completed",
          completedAt: new Date().toISOString(),
        },
      })
      set({ settings: next })
    },

    skipOnboarding: async (path, lastStep) => {
      const cur = get().settings?.onboardingProgress ?? initialOnboardingProgress()
      // A Settings re-run of a finished setup starts from a completed record;
      // leaving it early must not keep that stamp beside the new skip.
      const { completedAt: _completed, ...rest } = cur
      const next = await saveSettings({
        onboardingProgress: { ...rest, path, lastStep, skippedAt: new Date().toISOString() },
      })
      set({ settings: next })
    },

    dismissOnboardingFinishBar: async () => {
      const cur = get().settings?.onboardingProgress ?? initialOnboardingProgress()
      const next = await saveSettings({
        onboardingProgress: { ...cur, finishBarDismissed: true },
      })
      set({ settings: next })
    },

    setOnboardingProfile: async (patch) => {
      const cur = get().settings?.onboardingProfile ?? {}
      const next = await saveSettings({ onboardingProfile: { ...cur, ...patch } })
      set({ settings: next })
    },

    setProviderSettings: async (providerId, patch) => {
      // Cognia compatibility: same as `setProviderConfig`/`updateProviderSettings`.
      await get().setProviderConfig(providerId, patch)
    },

    // ---------------------------------------------------------------------------
    // Appearance setters
    // ---------------------------------------------------------------------------

    setBackground: async (patch) => {
      const cur = get().settings
      // Selecting a single wallpaper through rotation / daily wallpaper / manual
      // pick must clear any stale paired `activeIds` from a prior theme pack so
      // `resolveEffectiveWallpaperId` honors the new `activeId` immediately.
      const clearsPairedIds = patch.activeId !== undefined && !("activeIds" in patch)
      const merged: BackgroundSettings = {
        ...DEFAULT_BACKGROUND_SETTINGS,
        ...(cur?.background ?? {}),
        ...patch,
        ...(clearsPairedIds ? { activeIds: undefined } : {}),
      }
      const next = await saveSettings({ background: merged })
      set({ settings: next })
    },

    setLockScreen: async (patch) => {
      const cur = get().settings
      const merged: LockScreenSettings = {
        ...DEFAULT_LOCK_SCREEN,
        ...(cur?.lockScreen ?? {}),
        ...patch,
      }
      const next = await saveSettings({ lockScreen: merged })
      set({ settings: next })
    },

    addWallpaper: async (wallpaper) => {
      const cur = get().settings
      const list = cur?.wallpapers ?? []
      if (list.some((w) => w.id === wallpaper.id)) return
      const next = await saveSettings({ wallpapers: [...list, wallpaper] })
      set({ settings: next })
    },

    updateWallpaper: async (id, patch) => {
      const cur = get().settings
      const list = cur?.wallpapers ?? []
      const idx = list.findIndex((w) => w.id === id)
      if (idx < 0) return
      const updated = [...list]
      updated[idx] = { ...updated[idx], ...patch, id: updated[idx].id }
      const next = await saveSettings({ wallpapers: updated })
      set({ settings: next })
    },

    deleteWallpaper: async (id) => {
      const cur = get().settings
      const list = cur?.wallpapers ?? []
      const target = list.find((w) => w.id === id)
      // Built-in wallpapers cannot be deleted; ignore silently so callers
      // don't have to special-case them.
      if (!target || target.builtin) return
      const filtered = list.filter((w) => w.id !== id)
      // If the deleted wallpaper was active, clear the activeId so the
      // applier reverts to no-background instead of dangling on a missing id.
      const background = { ...DEFAULT_BACKGROUND_SETTINGS, ...(cur?.background ?? {}) }
      const patch: Partial<AppSettings> = { wallpapers: filtered }
      const pairedLight = background.activeIds?.light === id ? null : background.activeIds?.light
      const pairedDark = background.activeIds?.dark === id ? null : background.activeIds?.dark
      const pairedTouched =
        background.activeIds !== undefined &&
        (background.activeIds.light === id || background.activeIds.dark === id)
      if (background.activeId === id || pairedTouched) {
        const nextActiveIds =
          pairedLight || pairedDark
            ? { light: pairedLight ?? null, dark: pairedDark ?? null }
            : undefined
        const nextActiveId =
          background.activeId === id ? (pairedDark ?? pairedLight ?? null) : background.activeId
        patch.background = {
          ...background,
          activeId: nextActiveId,
          activeIds: nextActiveIds,
          enabled: nextActiveId !== null,
        }
      }
      const next = await saveSettings(patch)
      set({ settings: next })
    },

    setActiveWallpaper: async (id) => {
      const cur = get().settings
      const background = { ...DEFAULT_BACKGROUND_SETTINGS, ...(cur?.background ?? {}) }
      // Activating a single wallpaper auto-enables the background and clears
      // any paired `activeIds` from a previous theme pack so the explicit pick
      // always takes effect immediately. Passing null disables it.
      const next = await saveSettings({
        background: { ...background, activeId: id, activeIds: undefined, enabled: id !== null },
      })
      set({ settings: next })
    },

    setCustomCss: async (css) => {
      const next = await saveSettings({ customCss: css })
      set({ settings: next })
    },

    setCustomCssEnabled: async (enabled) => {
      const next = await saveSettings({ customCssEnabled: enabled })
      set({ settings: next })
    },

    setPluginSecurityPosture: async (posture) => {
      const next = await saveSettings({ pluginSecurityPosture: posture })
      set({ settings: next })
    },

    addImportedTheme: async (record) => {
      const cur = get().settings
      const list = cur?.importedVscodeThemes ?? []
      // Dedupe by both customThemeId AND sourceKey: a re-import targets the
      // same record (sourceKey matches) but is committed against the
      // original CustomTheme row, so customThemeId also matches. Prior to
      // sourceKey existing, only customThemeId was used — that filter
      // remains in place for back-compat with rows on disk.
      const filtered = list.filter((r) => {
        if (r.customThemeId === record.customThemeId) return false
        if (record.sourceKey && r.sourceKey === record.sourceKey) return false
        return true
      })
      const next = await saveSettings({
        importedVscodeThemes: [...filtered, record],
      })
      set({ settings: next })
    },

    removeImportedTheme: async (customThemeId) => {
      const cur = get().settings
      const list = cur?.importedVscodeThemes ?? []
      const next = await saveSettings({
        importedVscodeThemes: list.filter((r) => r.customThemeId !== customThemeId),
      })
      set({ settings: next })
    },
  }
})

registerAccountStorageLifecycle({
  id: "settings-store",
  clear() {
    settingsGeneration += 1
    cancelAnthropicSidecarRestart()
    useSettingsStore.setState({ settings: null, loaded: false, loadFailed: false, loadError: null })
  },
})
