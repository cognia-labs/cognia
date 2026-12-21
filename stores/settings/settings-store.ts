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
import type { ColorThemePreset, CustomTheme } from "@cognia/plugin-contract/types/plugin/plugin"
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
  ProviderModelUsageEntry,
  ProviderUIPreferences,
  UserProviderSettings,
} from "@cognia/provider-types/provider"

// Re-export rich provider types so existing components that import them
// from "@/stores/settings/settings-store" (matching Cognia's pattern)
// resolve cleanly without rewiring every component.
export type {
  CustomModelMetadata,
  CustomProviderSettings,
  ProviderModelUsageEntry,
  ProviderUIPreferences,
  UserProviderSettings,
}
import { addAlwaysAllow, getSettings, removeAlwaysAllow, saveSettings } from "@/lib/db/settings"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import {
  resolveSkillPanelPrefs,
  type PartialLastSkillView,
  type PartialSkillPanelPrefs,
  type SkillPanelPrefs,
} from "@/lib/skills/preferences"
import { emitSystemBusEvent, SystemEvents } from "@/lib/plugin/messaging/message-bus"
import { setApiKey, setProviderEnv } from "@/lib/ai/providers/sidecar-credentials"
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
import {
  adaptPresetToEnabledProviders,
  getBuiltInPreset,
} from "@cognia/provider-routing/built-in-presets"
import {
  computeEnabledProviderIds,
  seedDefaultMappingsIfNeeded,
} from "@/lib/routing/seed-default-mappings"

const settingsLog = loggers.store.child("settings")

function discoveryIdentity(row: Partial<UserProviderSettings> | undefined): string {
  return JSON.stringify({
    baseURL: row?.baseURL?.trim() ?? "",
    apiKey: row?.apiKey ?? "",
    apiKeys: row?.apiKeys ?? [],
    customHeaders: Object.entries(row?.customHeaders ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    apiProtocol: row?.apiProtocol ?? "",
    apiFlavor: row?.apiFlavor ?? "",
    bedrock: row?.bedrock
      ? {
          authMode: row.bedrock.authMode,
          region: row.bedrock.region ?? "",
          baseURL: row.bedrock.baseURL ?? "",
          apiKey: row.bedrock.apiKey ?? "",
          accessKeyId: row.bedrock.accessKeyId ?? "",
          profile: row.bedrock.profile ?? "",
          roleArn: row.bedrock.roleArn ?? "",
        }
      : null,
  })
}

/**
 * A discovered model list belongs to the endpoint and account that produced
 * it. When a write changes either, the old list (and its fetch stamp) would
 * keep presenting another engine's or account's inventory as current, so it
 * is dropped unless the same write supplies a fresh one.
 */
export function dropStaleDiscoveredModels<T extends Partial<UserProviderSettings>>(
  previous: Partial<UserProviderSettings> | undefined,
  next: T,
  patch: Partial<UserProviderSettings>
): T {
  if (!previous) return next
  if ("discoveredModels" in patch || "discoveredModelsLastFetched" in patch) return next
  if (next.discoveredModels === undefined && next.discoveredModelsLastFetched === undefined) {
    return next
  }
  if (discoveryIdentity(previous) === discoveryIdentity(next)) return next
  const cleared = { ...next }
  delete cleared.discoveredModels
  delete cleared.discoveredModelsLastFetched
  return cleared
}

/**
 * `name` / `models` are aliases of `customName` / `customModels` that the
 * profile projection and older readers consume, while the dialog edits the
 * canonical fields. Keep both in step on every write. A legacy patch that only
 * names an alias still reaches the canonical field.
 */
export function syncCustomProviderAliases(
  row: CustomProviderSettings,
  patch?: Partial<CustomProviderSettings>
): CustomProviderSettings {
  const next = { ...row }
  if (patch && patch.customName === undefined && patch.name !== undefined) {
    next.customName = patch.name
  }
  if (patch && patch.customModels === undefined && patch.models !== undefined) {
    next.customModels = patch.models
  }
  if (typeof next.customName === "string") next.name = next.customName
  if (Array.isArray(next.customModels)) next.models = next.customModels
  return next
}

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
  save: (patch: Partial<Omit<AppSettings, "id">>) => Promise<void>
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
  /**
   * Persist the API key to Dexie *and* push it down to the Rust process. If
   * the key changed, also tells the sidecar to restart so the SDK re-reads
   * `ANTHROPIC_API_KEY` on next spawn.
   */
  setApiKey: (key: string | null) => Promise<void>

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
  accentColor: string | null
  defaultProvider: string
  providerSettings: Record<string, UserProviderSettings>
  customProviders: CustomProviderSettings[]
  providerUsageStats: Record<string, ProviderModelUsageEntry[]>
  providerUIPreferences: ProviderUIPreferences
  providerOnboardingDismissed: boolean

  setTheme: (mode: AppTheme) => Promise<void>
  setColorTheme: (preset: ColorThemePreset) => Promise<void>
  setLanguage: (language: AppLanguage) => Promise<void>
  refreshSystemLanguage: () => void

  createCustomTheme: (theme: Omit<CustomTheme, "id">) => string
  updateCustomTheme: (id: string, updates: Partial<CustomTheme>) => void
  deleteCustomTheme: (id: string) => void
  setActiveCustomTheme: (id: string | null) => void
  /**
   * Activate a registered plugin theme by registry id (or null to clear).
   * Mutually exclusive with `activeCustomThemeId` — activating one nulls the
   * other. Applied live by `PluginThemeApplier`.
   */
  setActivePluginTheme: (id: string | null) => void
  /** Set (or clear, with null) the standalone accent color override. */
  setAccentColor: (color: string | null) => Promise<void>

  // ---- Alias routing (model mappings / strategy / presets) ----
  /** Merge a patch into `routingConfig` (strategy, constraints, timeouts). */
  setRoutingConfig: (patch: Partial<RoutingConfig>) => Promise<void>
  /** Insert or replace a model-alias mapping (stamps `updatedAt`). */
  upsertModelMapping: (mapping: ModelMapping) => Promise<void>
  removeModelMapping: (mappingId: string) => Promise<void>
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
  setProviderConfig: (
    providerId: string,
    patch: Partial<UserProviderSettings>,
    scope?: CustomProviderMutationScope
  ) => Promise<void>
  compareAndSwapProviderEndpoint: (
    providerId: string,
    expectedEndpoint: string,
    nextEndpoint: string
  ) => Promise<boolean>
  /** Cognia-compatible alias for `setProviderConfig`. */
  updateProviderSettings: (
    providerId: string,
    patch: Partial<UserProviderSettings>,
    scope?: CustomProviderMutationScope
  ) => Promise<void>
  upsertCustomProvider: (
    provider: CustomProviderSettings,
    scope?: CustomProviderMutationScope
  ) => Promise<void>
  /**
   * Add a new custom provider (returns its id).
   *
   * Accepts a partial shape — `id` is auto-generated when missing,
   * `providerId` mirrors `id`, and a few `UserProviderSettings`
   * fields default to safe values. This matches Cognia's component
   * call sites which pass only the user-entered fields.
   */
  addCustomProvider: (
    provider: {
      customName: string
      baseURL: string
      apiKey: string
      apiProtocol: import("@cognia/provider-types/provider").ApiProtocol
      apiFlavor?: import("@cognia/provider-types/provider").ApiFlavor
      customModels: string[]
      defaultModel?: string
      enabled?: boolean
      customModelMetadata?: Record<
        string,
        import("@cognia/provider-types/provider").CustomModelMetadata
      >
      discoveredModels?: import("@cognia/provider-types/provider").ProviderModelDiscoveryEntry[]
      discoveredModelsLastFetched?: number
      /** Static request headers (tenant, version, gateway routing). */
      customHeaders?: Record<string, string>
      inferenceDefaults?: import("@cognia/provider-types/provider").ProviderInferenceDefaults
      connectionParams?: import("@cognia/provider-types/provider").ProviderConnectionParams
      providerSpecificParams?: Record<string, unknown>
      advancedParams?: Record<string, unknown>
      id?: string
    },
    scope?: CustomProviderMutationScope
  ) => Promise<string>
  /** Patch an existing custom provider by id. */
  updateCustomProvider: (
    providerId: string,
    patch: Partial<CustomProviderSettings>
  ) => Promise<void>
  removeCustomProvider: (providerId: string) => Promise<void>
  /** Append a usage entry for a provider/model pair (for the cost tab). */
  recordProviderUsage: (
    providerId: string,
    modelId: string,
    entry: ProviderModelUsageEntry
  ) => Promise<void>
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
  /** Patch provider-level inference defaults (temperature, max tokens, …). */
  setProviderInferenceDefaults: (
    providerId: string,
    patch: Partial<NonNullable<UserProviderSettings["inferenceDefaults"]>>
  ) => Promise<void>
  /** Set a single provider-specific parameter value (reasoning_effort, …). */
  setProviderSpecificParam: (providerId: string, key: string, value: unknown) => Promise<void>
  /** Patch connection params (timeout, retries, concurrency limit). */
  setProviderConnectionParams: (
    providerId: string,
    patch: Partial<NonNullable<UserProviderSettings["connectionParams"]>>
  ) => Promise<void>
  /** Set a single advanced parameter value (response format, seed, …). */
  setProviderAdvancedParam: (providerId: string, key: string, value: unknown) => Promise<void>
  /** Reset all params to undefined for a provider. */
  resetProviderParams: (providerId: string) => Promise<void>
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

async function syncApiKeyToTauri(key: string | null | undefined) {
  if (!isTauri()) return
  try {
    await setApiKey(key && key.trim() ? key : null)
  } catch (err) {
    settingsLog.warn("Saving API key failed; check OS keychain access.", { error: err })
  }
}

// `claude_set_provider_env` only mutates the sidecar's in-memory env state —
// the running subprocess still has to be restarted for the Anthropic SDK to
// pick up a new ANTHROPIC_API_KEY/ANTHROPIC_BASE_URL (it reads env once, at
// spawn time). Editing the field in Settings fires `setProviderConfig` on
// every keystroke, so restart immediately would kill in-flight turns —
// coalesce rapid edits into a single restart after the user stops typing.
const ANTHROPIC_ENV_RESTART_DEBOUNCE_MS = 800
let anthropicEnvRestartTimer: ReturnType<typeof setTimeout> | null = null
let lastAppliedAnthropicEnv: { apiKey: string | null; baseURL: string | null } | null = null

function scheduleAnthropicSidecarRestart(apiKey: string | null, baseURL: string | null) {
  if (
    lastAppliedAnthropicEnv &&
    lastAppliedAnthropicEnv.apiKey === apiKey &&
    lastAppliedAnthropicEnv.baseURL === baseURL
  ) {
    return
  }
  lastAppliedAnthropicEnv = { apiKey, baseURL }
  if (anthropicEnvRestartTimer) clearTimeout(anthropicEnvRestartTimer)
  anthropicEnvRestartTimer = setTimeout(() => {
    anthropicEnvRestartTimer = null
    restartSidecar().catch((err) => {
      settingsLog.warn("Restarting sidecar after settings change failed.", { error: err })
      reportSidecarRestartFailure(err)
    })
  }, ANTHROPIC_ENV_RESTART_DEBOUNCE_MS)
}

/**
 * Record an Anthropic env that was applied via an *immediate* restart (e.g. the
 * provider switch in `setDefaultProvider`). Keeping `lastAppliedAnthropicEnv` in
 * sync means a subsequent identical `setProviderConfig` edit is correctly
 * deduped by `scheduleAnthropicSidecarRestart` instead of triggering a second,
 * redundant debounced restart that could kill an in-flight turn.
 */
function markAnthropicEnvApplied(apiKey: string | null, baseURL: string | null) {
  lastAppliedAnthropicEnv = { apiKey, baseURL }
  if (anthropicEnvRestartTimer) {
    clearTimeout(anthropicEnvRestartTimer)
    anthropicEnvRestartTimer = null
  }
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
  accentColor: string | null
  defaultProvider: string
  providerSettings: Record<string, UserProviderSettings>
  customProviders: CustomProviderSettings[]
  providerUsageStats: Record<string, ProviderModelUsageEntry[]>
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
const EMPTY_PROVIDER_USAGE_STATS: Record<string, ProviderModelUsageEntry[]> = {}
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
    accentColor: s?.accentColor ?? null,
    defaultProvider: s?.defaultProvider ?? "",
    providerSettings: s?.providerSettings ?? EMPTY_PROVIDER_SETTINGS,
    customProviders: s?.customProviders ?? EMPTY_CUSTOM_PROVIDERS,
    providerUsageStats: s?.providerUsageStats ?? EMPTY_PROVIDER_USAGE_STATS,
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
 * The object/array flat fields. Every `set({ settings })` re-derives them —
 * the `{...DEFAULTS, ...slice}` merges allocate fresh objects, and a
 * `saveSettings` resolution hands back a wholly fresh row — so without
 * reconciliation an unrelated write (say, activating a custom theme)
 * delivers a new `background`/`wallpapers` reference to every subscriber.
 * `BackgroundApplier` was the visible casualty: each write re-ran its
 * effect and re-minted the wallpaper's blob URL, flashing the background
 * layer for a frame. Scalar fields don't need this — `Object.is` already
 * dedupes them.
 */
const STRUCTURAL_FLAT_KEYS = [
  "customThemes",
  "providerSettings",
  "customProviders",
  "providerUsageStats",
  "providerUIPreferences",
  "background",
  "lockScreen",
  "wallpapers",
  "monacoLink",
  "autoMode",
  "importedVscodeThemes",
] as const satisfies readonly (keyof FlatPluginFields)[]

/**
 * Structural equality over plain-JSON values. `AppSettings` slices are
 * Dexie-persisted data — no functions, class instances, or cycles — so a
 * recursive key/value walk is exact.
 */
function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => deepEqual(item, b[i]))
    )
  }
  const aRecord = a as Record<string, unknown>
  const bRecord = b as Record<string, unknown>
  const aKeys = Object.keys(aRecord)
  if (aKeys.length !== Object.keys(bRecord).length) return false
  return aKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(bRecord, key) && deepEqual(aRecord[key], bRecord[key])
  )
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

let updateSettingsSaveQueue: Promise<void> = Promise.resolve()
let providerMutationQueue: Promise<unknown> = Promise.resolve()

/** Optional account-bound persistence for native-only connection references. */
type CustomProviderMutationScope = NonNullable<
  NonNullable<Parameters<typeof saveSettings>[1]>["scope"]
>

function enqueueProviderMutation<T>(task: () => Promise<T>): Promise<T> {
  const next = providerMutationQueue.catch(() => undefined).then(task)
  providerMutationQueue = next.catch(() => undefined)
  return next
}

export const useSettingsStore = create<SettingsState>((rawSet, get, api) => {
  // The initial flat projection — also the baseline the reconciler compares
  // the first `set` against.
  const initialFlat = deriveFlatPluginFields(null)
  let prevFlat: FlatPluginFields = initialFlat
  /**
   * Hand subscribers the previous object/array reference whenever a
   * re-derived field's contents did not actually change (see
   * STRUCTURAL_FLAT_KEYS for why churn is harmful). Scalars are already
   * deduped by zustand's Object.is comparison.
   */
  const reconcileFlat = (next: FlatPluginFields): FlatPluginFields => {
    let out: FlatPluginFields | null = null
    for (const key of STRUCTURAL_FLAT_KEYS) {
      if (prevFlat[key] !== next[key] && deepEqual(prevFlat[key], next[key])) {
        out ??= { ...next }
        // Keyed writes through the union can't carry the per-key field type —
        // the loop invariant keeps `key` aligned with its own field.
        ;(out as Record<keyof FlatPluginFields, unknown>)[key] = prevFlat[key]
      }
    }
    const reconciled = out ?? next
    prevFlat = reconciled
    return reconciled
  }
  // Intercept every state update: if the update modifies `settings`, also
  // re-derive the plugin-facing flat fields. This keeps the two views
  // (nested AppSettings + plugin-flat fields) in lockstep without
  // touching the 30+ existing call sites that only know about
  // `set({ settings: next })`.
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
          // Derived first: a flat field the same update names itself (a test or
          // story seeding a specific state) keeps the value it was given.
          return {
            ...reconcileFlat(
              deriveFlatPluginFields((partial.settings ?? state.settings) as AppSettings | null)
            ),
            ...partial,
          } as Partial<SettingsState>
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
   * `followStoredSettings` does not read the row back from Dexie and run a
   * second 11-tree `reconcileFlat`.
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

  let selfInvokeToolQueue: Promise<void> = Promise.resolve()
  const setSelfInvokeTool = (
    key: keyof NonNullable<AppSettings["selfInvokeTools"]>,
    enabled: boolean
  ): Promise<void> => {
    const task = selfInvokeToolQueue
      .catch(() => undefined)
      .then(async () => {
        const current = get().settings?.selfInvokeTools
        const next = await saveSettings({ selfInvokeTools: { ...current, [key]: enabled } })
        set({ settings: next })
      })
    selfInvokeToolQueue = task.catch(() => undefined)
    return task
  }

  const mutateProviderConfig = (
    providerId: string,
    buildPatch: (existing: UserProviderSettings | undefined) => Partial<UserProviderSettings>,
    scope?: CustomProviderMutationScope
  ) =>
    enqueueProviderMutation(async () => {
      scope?.assertActive()
      const cur = get().settings
      const previous = cur?.providerSettings?.[providerId]
      const patch = buildPatch(previous)
      const existing =
        previous ??
        ({
          providerId,
          enabled: false,
          defaultModel: "",
        } as UserProviderSettings)
      const map = { ...(cur?.providerSettings ?? {}) }
      map[providerId] = dropStaleDiscoveredModels(
        previous,
        { ...existing, ...patch, providerId },
        patch
      )
      const next = scope
        ? await saveSettings({ providerSettings: map }, { scope })
        : await saveSettings({ providerSettings: map })
      scope?.assertActive()
      set({ settings: next })
      if (
        isTauri() &&
        providerId === "anthropic" &&
        next.defaultProvider === providerId &&
        ("apiKey" in patch || "baseURL" in patch)
      ) {
        const cfg = map[providerId]
        const apiKey = cfg?.apiKey ?? null
        const baseURL = cfg?.baseURL ?? null
        try {
          await setProviderEnv(apiKey, baseURL)
          scheduleAnthropicSidecarRestart(apiKey, baseURL)
        } catch (err) {
          settingsLog.warn("Updating provider environment failed.", { error: err })
        }
      }
    })

  return {
    settings: null,
    loaded: false,
    loadFailed: false,
    loadError: null,
    ...initialFlat,

    load: async () => {
      if (get().loaded) return
      try {
        const raw = await getSettings()
        const { settings: sanitized, repairedKeys } = sanitizeAppearanceSettingsRow(raw)
        const repaired = repairImportedVscodeThemes(sanitized)
        // Seed default tier aliases (fast/balanced/powerful/reasoning) once for
        // fresh users so the alias-routing engine activates without manual
        // setup. Idempotent: returns the same object when mappings already
        // exist or no providers are enabled.
        const seeded = seedDefaultMappingsIfNeeded(repaired)
        // Persist whatever the repair + seed changed so subsequent loads observe
        // it. The repair is purely subtractive (drops orphans / collapses
        // duplicate sourceKey rows / sanitizes corrupted appearance fields) and
        // the seed only fills an empty modelMappings, so neither loses the user's intent.
        const patch: Partial<Omit<AppSettings, "id">> = {}
        for (const key of repairedKeys) {
          patch[key] = sanitized[key] as never
        }
        if (repaired.importedVscodeThemes !== sanitized.importedVscodeThemes) {
          patch.importedVscodeThemes = repaired.importedVscodeThemes
        }
        if (seeded.modelMappings !== repaired.modelMappings) {
          patch.modelMappings = seeded.modelMappings
        }
        // A repair, not an edit — the user never asked for it, so a paired
        // client must not replay it onto its host (dropping an orphaned
        // imported-theme row locally should not delete it on the desktop).
        // The store keeps the row the save stored (its `updatedAt` included),
        // or the row follower would read it back as someone else's change.
        const s =
          Object.keys(patch).length > 0
            ? await saveSettings(patch, { mirrorToHost: false })
            : seeded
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
            await syncProviderProfilesFromSettings(s)
          } catch (err) {
            // A re-derivable projection; the next provider save retries it.
            settingsLog.warn("Syncing provider profiles failed.", { error: err })
          }
        }
        // Push the API key to the Rust process on first load. The user expects
        // their previously-entered key to be active without a manual save.
        if (controlsNativeHost && s.apiKey) {
          await syncApiKeyToTauri(s.apiKey)
        }
        // Mirror the persisted network proxy config into the Rust
        // `proxy_config::current()` slot so reqwest clients honour it from
        // the very first outbound request. Lazy-import so the network-proxy
        // store doesn't cycle through this file.
        if (!controlsNativeHost) return
        try {
          const { applyProxyToRust, maybeAutoDetectProxy } = await import("@/stores/network-proxy")
          // An absent row is still an explicit Off policy. Native outbound
          // traffic stays Uninitialized until this acknowledgement arrives,
          // preventing boot-time requests from racing ahead as direct calls.
          await applyProxyToRust(s.networkProxy)
          // Fire-and-forget: when mode is `auto`, re-probe local proxies and
          // adopt the current port without blocking boot.
          void maybeAutoDetectProxy()
        } catch (err) {
          settingsLog.warn("Applying network proxy settings to Rust host failed.", { error: err })
          // Outgoing requests are now blocked rather than silently bypassing
          // the policy. Surface the failure so the user can repair settings.
          reportProxyFailure(err)
        }
      } catch (err) {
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

    save: async (patch) => {
      const normalizedPatch = { ...patch }
      const curSettings = get().settings
      const curMotion = curSettings?.motion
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
          ...(curMotion ?? {}),
          reduce: Boolean(normalizedPatch.reduceMotion),
        }
      }
      // Record a device-local manual override snooze when the user explicitly
      // changes `theme` while auto-mode is enabled; clear it when the user
      // changes auto-mode configuration directly.
      if (normalizedPatch.autoMode !== undefined) {
        clearLocalAutoModeManualOverride()
      } else if (normalizedPatch.theme !== undefined && curSettings?.autoMode?.enabled === true) {
        recordLocalAutoModeManualOverride()
      }
      const next = await saveSettings(normalizedPatch)
      set({ settings: next })
      // If the patch touched `networkProxy`, push the new config into the
      // Rust process so reqwest clients see the change before the next
      // outbound call. Other patches don't need this hop.
      if (patch.networkProxy !== undefined) {
        try {
          const { applyProxyToRust } = await import("@/stores/network-proxy")
          await applyProxyToRust(next.networkProxy)
        } catch (err) {
          settingsLog.warn("Applying network proxy settings to Rust host failed.", { error: err })
          reportProxyFailure(err)
        }
      }
    },

    saveUpdateSettings: (patch) => {
      const task = updateSettingsSaveQueue
        .catch(() => undefined)
        .then(async () => {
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
        })
      updateSettingsSaveQueue = task
      return task
    },

    resetSettings: async (keys) => {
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
      const cur = get().settings ?? (await getSettings())
      const builtinTools: BuiltinToolsConfig = {
        ...DEFAULT_BUILTIN_TOOLS,
        ...(cur.builtinTools ?? {}),
        [category]: enabled,
      }
      const next = await saveSettings({ builtinTools })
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

    setApiKey: async (key) => {
      const previous = get().settings?.apiKey ?? undefined
      const trimmed = key && key.trim() ? key.trim() : undefined
      const next = await saveSettings({ apiKey: trimmed })
      set({ settings: next })
      await syncApiKeyToTauri(trimmed ?? null)
      // Only restart if the key actually changed.
      if (previous !== trimmed && isTauri()) {
        try {
          await restartSidecar()
        } catch (err) {
          settingsLog.warn("Restarting sidecar after settings update failed.", { error: err })
          reportSidecarRestartFailure(err)
        }
      }
    },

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

    setColorTheme: async (preset) => {
      const next = await saveSettings({ colorTheme: preset, activeThemePackId: null })
      set({ settings: next })
      emitSystemBusEvent(SystemEvents.THEME_CHANGED, { colorTheme: preset })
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
      const deletedActive = cur?.activeCustomThemeId === id
      const activeCustomThemeId = deletedActive ? null : (cur?.activeCustomThemeId ?? null)
      const imported = Array.isArray(cur?.importedVscodeThemes) ? cur.importedVscodeThemes : []
      const nextImported = imported.filter((r) => r.customThemeId !== id)
      const patch: Partial<Omit<AppSettings, "id">> = {
        customThemes: next,
        activeCustomThemeId,
        ...(deletedActive ? { activeThemePackId: null } : {}),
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

    setActiveCustomTheme: (id) => {
      const cur = get().settings
      // Activating a custom theme (or a preset via null) clears any live
      // plugin theme and theme-pack pointer so active state stays truthful.
      const patch = {
        activeCustomThemeId: id,
        activePluginThemeId: null,
        activeThemePackId: null,
      }
      set({ settings: { ...(cur ?? DEFAULTS), ...patch } })
      persistOptimistic(patch, "Persisting active custom theme failed.")
    },

    setActivePluginTheme: (id) => {
      const cur = get().settings
      // Mutually exclusive with the custom-theme pointer (see above).
      const patch = {
        activePluginThemeId: id,
        activeCustomThemeId: null,
        activeThemePackId: null,
      }
      set({ settings: { ...(cur ?? DEFAULTS), ...patch } })
      persistOptimistic(patch, "Persisting active plugin theme failed.")
      emitSystemBusEvent(SystemEvents.THEME_CHANGED, { activePluginThemeId: id })
    },

    setAccentColor: async (color) => {
      const next = await saveSettings({ accentColor: color })
      set({ settings: next })
      emitSystemBusEvent(SystemEvents.THEME_CHANGED, { accentColor: color })
    },

    // ---- Alias routing (model mappings / strategy / presets) ----

    setRoutingConfig: async (patch) => {
      const cur = get().settings?.routingConfig ?? DEFAULT_ROUTING_CONFIG
      const next = await saveSettings({ routingConfig: { ...cur, ...patch } })
      set({ settings: next })
    },

    upsertModelMapping: async (mapping) => {
      const list = get().settings?.modelMappings ?? []
      const stamped = { ...mapping, updatedAt: Date.now() }
      const idx = list.findIndex((m) => m.id === mapping.id)
      const updated =
        idx >= 0 ? list.map((m) => (m.id === mapping.id ? stamped : m)) : [...list, stamped]
      const next = await saveSettings({ modelMappings: updated })
      set({ settings: next })
    },

    removeModelMapping: async (mappingId) => {
      const list = get().settings?.modelMappings ?? []
      const next = await saveSettings({ modelMappings: list.filter((m) => m.id !== mappingId) })
      set({ settings: next })
    },

    activateRoutingPreset: async (presetId, mode) => {
      const cur = get().settings
      const preset = getBuiltInPreset(presetId)
      if (!preset) return

      // Adapt to the providers that are actually enabled right now (shared with
      // the fresh-user seeding path). Anthropic works without a providerSettings
      // entry (sidecar OAuth/API key), so it is always considered enabled unless
      // explicitly disabled.
      const enabledIds = computeEnabledProviderIds(cur)
      const adapted = adaptPresetToEnabledProviders(preset, enabledIds)

      const existingMappings = cur?.modelMappings ?? []
      const existingConfig = cur?.routingConfig ?? DEFAULT_ROUTING_CONFIG
      const presets = cur?.routingPresets ?? DEFAULT_ROUTING_PRESETS_STATE

      const now = Date.now()
      const stamped: ModelMapping[] = adapted.mappings.map((m, i) => ({
        ...m,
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

      const next = await saveSettings({
        modelMappings: mergedMappings,
        routingConfig: { ...existingConfig, ...adapted.routingConfig, strategy: adapted.strategy },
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
      set({ settings: next })
    },

    revertRoutingPreset: async () => {
      const cur = get().settings
      const snapshot = cur?.routingPresets?.preActivationSnapshot
      if (!snapshot) return
      const next = await saveSettings({
        modelMappings: snapshot.mappings,
        routingConfig: snapshot.routingConfig,
        routingPresets: {
          ...(cur?.routingPresets ?? DEFAULT_ROUTING_PRESETS_STATE),
          activePresetId: null,
          preActivationSnapshot: null,
        },
      })
      set({ settings: next })
    },

    setDefaultProvider: (providerId) =>
      enqueueProviderMutation(async () => {
        const cur = get().settings
        // Keep the (defaultModel, defaultProvider) pair coherent: a stale model
        // from the previous provider would otherwise ride along and be sent to
        // the new provider's base URL. Only rewritten when the current default
        // model isn't servable by the new provider (see the resolver's contract).
        const { resolveSyncedDefaultModelForProvider } = await import("@/lib/ai/model-options")
        const decision = resolveSyncedDefaultModelForProvider(
          providerId,
          cur?.defaultModel,
          cur?.providerSettings,
          cur?.customProviders
        )
        const next = await saveSettings({
          defaultProvider: providerId,
          ...(decision.action === "set"
            ? { defaultModel: decision.model }
            : decision.action === "clear"
              ? { defaultModel: undefined }
              : {}),
        })
        set({ settings: next })
        // `ApiKeyState` (Rust) is an Anthropic-only env slot — only push to it,
        // and only restart the sidecar, when switching TO the Anthropic
        // provider. Every other provider is read fresh per-turn by the ai-sdk
        // dispatch path (`providerCredentials`), so no push/restart is needed
        // and pushing here would silently corrupt the Anthropic env slot.
        if (isTauri() && providerId === "anthropic") {
          const cfg = next.providerSettings?.[providerId]
          const apiKey = cfg?.apiKey ?? null
          const baseURL = cfg?.baseURL ?? null
          try {
            await setProviderEnv(apiKey, baseURL)
            await restartSidecar()
            // We just restarted with this exact env — record it so a following
            // identical config edit doesn't schedule a second debounced restart.
            markAnthropicEnvApplied(apiKey, baseURL)
          } catch (err) {
            settingsLog.warn("Updating provider environment or restarting sidecar failed.", {
              error: err,
            })
          }
        }
      }),

    setProviderConfig: (providerId, patch, scope) =>
      mutateProviderConfig(providerId, () => patch, scope),

    compareAndSwapProviderEndpoint: async (providerId, expectedEndpoint, nextEndpoint) => {
      let swapped = false
      await enqueueProviderMutation(async () => {
        const current = get().settings
        const existing = current?.providerSettings?.[providerId]
        if ((existing?.baseURL ?? "") !== expectedEndpoint) return
        const map = { ...(current?.providerSettings ?? {}) }
        map[providerId] = {
          ...(existing ?? { providerId, enabled: false, defaultModel: "" }),
          providerId,
          baseURL: nextEndpoint,
        }
        const next = await saveSettings({ providerSettings: map })
        set({ settings: next })
        swapped = true
        if (isTauri() && providerId === "anthropic" && next.defaultProvider === providerId) {
          const config = map[providerId]
          try {
            await setProviderEnv(config?.apiKey ?? null, nextEndpoint)
            scheduleAnthropicSidecarRestart(config?.apiKey ?? null, nextEndpoint)
          } catch (error) {
            settingsLog.warn("Updating provider environment failed.", { error })
          }
        }
      })
      return swapped
    },

    updateProviderSettings: async (providerId, patch, scope) => {
      // Cognia-compatible alias — components written for Cognia call this.
      await get().setProviderConfig(providerId, patch, scope)
    },

    upsertCustomProvider: (provider, scope) =>
      enqueueProviderMutation(async () => {
        scope?.assertActive()
        const cur = get().settings
        const list = cur?.customProviders ?? []
        const idx = list.findIndex((p) => p.id === provider.id)
        const previous = idx >= 0 ? list[idx] : undefined
        const row = dropStaleDiscoveredModels(
          previous,
          syncCustomProviderAliases(provider),
          // A full-row upsert carries the previous list unchanged unless the
          // caller replaced it; compare by reference to tell the two apart.
          previous && provider.discoveredModels !== previous.discoveredModels
            ? { discoveredModels: provider.discoveredModels }
            : {}
        )
        const updated =
          idx >= 0 ? list.map((p) => (p.id === provider.id ? row : p)) : [...list, row]
        const next = scope
          ? await saveSettings({ customProviders: updated }, { scope, mirrorToHost: false })
          : await saveSettings({ customProviders: updated })
        scope?.assertActive()
        set({ settings: next })
      }),

    addCustomProvider: async (provider, scope) => {
      scope?.assertActive()
      const id = provider.id || `custom-${Date.now().toString(36)}`
      const full: CustomProviderSettings = {
        // UserProviderSettings base
        providerId: id,
        defaultModel: provider.defaultModel ?? provider.customModels[0] ?? "",
        enabled: provider.enabled ?? true,
        apiKey: provider.apiKey,
        baseURL: provider.baseURL,
        ...(provider.apiFlavor ? { apiFlavor: provider.apiFlavor } : {}),
        // Transport and parameter fields the create dialog submits. The edit
        // path spreads its patch, so these must survive the first save too.
        ...(provider.customHeaders && Object.keys(provider.customHeaders).length > 0
          ? { customHeaders: { ...provider.customHeaders } }
          : {}),
        ...(provider.inferenceDefaults ? { inferenceDefaults: provider.inferenceDefaults } : {}),
        ...(provider.connectionParams ? { connectionParams: provider.connectionParams } : {}),
        ...(provider.providerSpecificParams
          ? { providerSpecificParams: provider.providerSpecificParams }
          : {}),
        ...(provider.advancedParams ? { advancedParams: provider.advancedParams } : {}),
        // CustomProviderSettings extension
        id,
        isCustom: true,
        name: provider.customName,
        customName: provider.customName,
        customModels: provider.customModels,
        customModelMetadata: provider.customModelMetadata,
        apiProtocol: provider.apiProtocol,
        models: provider.customModels,
        discoveredModels: provider.discoveredModels,
        discoveredModelsLastFetched: provider.discoveredModelsLastFetched,
      }
      await get().upsertCustomProvider(full, scope)
      scope?.assertActive()
      return id
    },

    updateCustomProvider: (providerId, patch) =>
      enqueueProviderMutation(async () => {
        const cur = get().settings
        const list = cur?.customProviders ?? []
        const idx = list.findIndex((p) => p.id === providerId)
        if (idx < 0) return
        const updated = [...list]
        updated[idx] = dropStaleDiscoveredModels(
          list[idx],
          syncCustomProviderAliases(
            { ...updated[idx], ...patch, id: providerId, isCustom: true },
            patch
          ),
          patch
        )
        const next = await saveSettings({ customProviders: updated })
        set({ settings: next })
      }),

    removeCustomProvider: (providerId) =>
      enqueueProviderMutation(async () => {
        const cur = get().settings
        const list = cur?.customProviders ?? []
        const customProviders = list.filter((provider) => provider.id !== providerId)
        const modelMappings = (cur?.modelMappings ?? [])
          .map((mapping) => ({
            ...mapping,
            providers: mapping.providers.filter((entry) => entry.providerId !== providerId),
          }))
          .filter((mapping) => mapping.providers.length > 0)
        const providerUIPreferences: ProviderUIPreferences = {
          ...DEFAULT_PROVIDER_UI_PREFERENCES,
          ...(cur?.providerUIPreferences ?? {}),
          selectedProviderId:
            cur?.providerUIPreferences?.selectedProviderId === providerId
              ? undefined
              : cur?.providerUIPreferences?.selectedProviderId,
          comparisonProviderIds: cur?.providerUIPreferences?.comparisonProviderIds?.filter(
            (id) => id !== providerId
          ),
        }
        const patch: Partial<AppSettings> = {
          customProviders,
          modelMappings,
          providerUIPreferences,
        }

        if (cur?.defaultProvider === providerId) {
          const fallbackProviderId =
            Object.entries(cur.providerSettings ?? {}).find(
              ([, settings]) => settings.enabled
            )?.[0] ?? customProviders.find((provider) => provider.enabled)?.id
          const { resolveDefaultModelForProvider } = await import("@/lib/ai/model-options")
          patch.defaultProvider = fallbackProviderId
          patch.defaultModel = fallbackProviderId
            ? resolveDefaultModelForProvider(
                fallbackProviderId,
                undefined,
                cur.providerSettings,
                customProviders
              )
            : undefined
        }

        const next = await saveSettings({
          ...patch,
        })
        set({ settings: next })
      }),

    recordProviderUsage: (providerId, modelId, entry) =>
      enqueueProviderMutation(async () => {
        const cur = get().settings
        const stats = { ...(cur?.providerUsageStats ?? {}) }
        const key = `${providerId}:${modelId}`
        const list = stats[key] ?? []
        // Cap retained history at 500 newest entries per (provider:model) pair
        // so the singleton row doesn't grow without bound.
        const trimmed = [...list, entry].slice(-500)
        stats[key] = trimmed
        const next = await saveSettings({ providerUsageStats: stats })
        set({ settings: next })
      }),

    setProviderUIPreferences: (patch) =>
      enqueueProviderMutation(async () => {
        const cur = get().settings
        const merged: ProviderUIPreferences = {
          ...DEFAULT_PROVIDER_UI_PREFERENCES,
          ...(cur?.providerUIPreferences ?? {}),
          ...patch,
        }
        const optimisticSettings = cur ? { ...cur, providerUIPreferences: merged } : null
        if (optimisticSettings) set({ settings: optimisticSettings })
        try {
          const next = await saveSettings({ providerUIPreferences: merged })
          set({ settings: next })
        } catch (error) {
          // Roll back only if no unrelated settings update replaced this exact
          // optimistic snapshot while the write was in flight.
          if (optimisticSettings && get().settings === optimisticSettings) {
            set({ settings: cur })
          }
          throw error
        }
      }),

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

    setProviderInferenceDefaults: (providerId, patch) =>
      mutateProviderConfig(providerId, (cur) => ({
        inferenceDefaults: { ...(cur?.inferenceDefaults ?? {}), ...patch },
      })),

    setProviderSpecificParam: (providerId, key, value) =>
      mutateProviderConfig(providerId, (cur) => {
        const params = { ...(cur?.providerSpecificParams ?? {}) }
        if (value === undefined || value === null || value === "") {
          delete params[key]
        } else {
          params[key] = value
        }
        return { providerSpecificParams: params }
      }),

    setProviderConnectionParams: (providerId, patch) =>
      mutateProviderConfig(providerId, (cur) => ({
        connectionParams: { ...(cur?.connectionParams ?? {}), ...patch },
      })),

    setProviderAdvancedParam: (providerId, key, value) =>
      mutateProviderConfig(providerId, (cur) => {
        const params = { ...(cur?.advancedParams ?? {}) }
        if (value === undefined || value === null || value === "") {
          delete params[key]
        } else {
          params[key] = value
        }
        return { advancedParams: params }
      }),

    resetProviderParams: async (providerId) => {
      await get().setProviderConfig(providerId, {
        inferenceDefaults: undefined,
        providerSpecificParams: undefined,
        connectionParams: undefined,
        advancedParams: undefined,
      })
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
