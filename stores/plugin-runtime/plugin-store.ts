/**
 * Plugin Store - Zustand store for managing plugin state
 */

import { registerAccountStorageLifecycle } from "@/lib/accounts/account-storage-registry"
import { create } from "zustand"
import { persist } from "zustand/middleware"
import {
  createAccountScopedPersistLifecycle,
  persistCoalescedLocalStorage,
  readPersistedStorageState,
  safeLocalStorageGetItem,
} from "@/stores/persist-storage"
import { invoke } from "@tauri-apps/api/core"
import type {
  ExtensionCompatibilityDiagnostic,
  ExtensionDescriptor,
  PluginInstallRootKind,
  Plugin,
  PluginManifest,
  PluginStatus,
  PluginSource,
  PluginStoreState,
  PluginPermission,
  PluginPermissionDecision,
  PluginPermissionPolicy,
  PluginTool,
  PluginA2UIComponent,
  PluginCommand,
  PluginHooks,
  PluginSystemEvent,
  PluginVerificationSnapshot,
  PluginReview,
} from "@cognia/plugin-contract/types/plugin/index"
import type { AgentModeConfig } from "@cognia/plugin-contract/types/agent/agent-mode"
import type { PluginPointGovernanceMode } from "@/lib/plugin/contracts/plugin-points"
import { buildExtensionDescriptor } from "@/lib/plugin/core/descriptor"
import { resolvePluginRuntimeConfig } from "@/lib/plugin/core/config-references"
import { grantPluginPermission } from "@/lib/plugin/core/transport"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { loggers } from "@cognia/logging"
import { installPluginRecordReader } from "@/lib/plugin/registries/plugin-liveness"
import { installHostPluginDispatch } from "@/lib/plugin/core/install-plugin-host-dispatch"
import { resolvePluginIcon } from "@/lib/plugin/utils/icon"
import { purgePluginAccountData } from "@/lib/plugin/api/storage-api"

const PLUGIN_POLICY_STORAGE_KEY = "cognia.plugins.policy"

const PLUGIN_POLICY_DEFAULTS = {
  governance: "warn" as PluginPointGovernanceMode,
  signatureRequired: true,
  autoUpdate: false,
}

/** Read and parse `cognia.plugins.policy` once (shared across initialize and scanPlugins). */
function readPersistedPluginPolicy(): {
  governance: PluginPointGovernanceMode
  signatureRequired: boolean
  autoUpdate: boolean
} {
  const fromEnv =
    typeof process !== "undefined" ? process.env?.COGNIA_PLUGIN_POINT_GOVERNANCE_MODE : undefined
  const envGovernance: PluginPointGovernanceMode | null =
    fromEnv === "warn" || fromEnv === "block" ? fromEnv : null

  const raw =
    typeof window === "undefined" ? null : safeLocalStorageGetItem(PLUGIN_POLICY_STORAGE_KEY)
  if (!raw) {
    return {
      ...PLUGIN_POLICY_DEFAULTS,
      ...(envGovernance ? { governance: envGovernance } : {}),
    }
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      governance: envGovernance ?? (parsed?.governance === "block" ? "block" : "warn"),
      signatureRequired:
        typeof parsed?.signatureRequired === "boolean"
          ? parsed.signatureRequired
          : PLUGIN_POLICY_DEFAULTS.signatureRequired,
      autoUpdate:
        typeof parsed?.autoUpdate === "boolean"
          ? parsed.autoUpdate
          : PLUGIN_POLICY_DEFAULTS.autoUpdate,
    }
  } catch {
    return {
      ...PLUGIN_POLICY_DEFAULTS,
      ...(envGovernance ? { governance: envGovernance } : {}),
    }
  }
}

function resolvePluginPointGovernanceMode(): PluginPointGovernanceMode {
  return readPersistedPluginPolicy().governance
}

const log = loggers.plugin

/**
 * Out-of-band last-used timestamps keyed by pluginId.
 *
 * Kept outside `usePluginStore.plugins` so high-frequency tool/command
 * invocations (`updateLastUsedAt`) never replace `state.plugins`, never fan
 * out to `usePluginStore(s => s.plugins)` subscribers (e.g. character packs),
 * and never trigger full-store `localStorage` serialization.
 */
const pluginLastUsedAtRegistry = new Map<string, number>()

export function getPluginLastUsedAt(pluginId: string): number | undefined {
  return (
    pluginLastUsedAtRegistry.get(pluginId) ??
    usePluginStore.getState().plugins[pluginId]?.lastUsedAt
  )
}

export interface DiscoverPluginBatchItem {
  manifest: PluginManifest
  source: PluginSource
  path: string
  options?: PluginDiscoveryOptions
  autoInstall?: boolean
}

function slimBuiltinManifestForPersist(manifest: PluginManifest): PluginManifest {
  // Built-in manifests are rehydrated from the static registry during
  // `scanBrowserBuiltins()` on every boot. Persisting only the compact identity
  // shell avoids writing 150–400 KB of redundant i18n/schema/tool metadata into
  // localStorage on every store flush.
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    type: manifest.type,
    capabilities: manifest.capabilities,
  }
}

// =============================================================================
// Store State Interface
// =============================================================================

interface PluginState extends PluginStoreState {
  /** Explicit uninstall intent; discovery must never restore a bundled fallback. */
  removedPlugins: Record<string, true>
  // Actions - Plugin Lifecycle
  discoverPlugin: (
    manifest: PluginManifest,
    source: PluginSource,
    path: string,
    options?: PluginDiscoveryOptions
  ) => void
  discoverPluginsBatch: (items: DiscoverPluginBatchItem[]) => void
  installPlugin: (pluginId: string) => Promise<void>
  loadPlugin: (pluginId: string, options?: PluginLifecycleActionOptions) => Promise<void>
  enablePlugin: (pluginId: string, options?: PluginLifecycleActionOptions) => Promise<void>
  disablePlugin: (pluginId: string, options?: PluginLifecycleActionOptions) => Promise<void>
  unloadPlugin: (pluginId: string, options?: PluginLifecycleActionOptions) => Promise<void>
  uninstallPlugin: (pluginId: string, options?: PluginUninstallOptions) => Promise<void>

  // Actions - Plugin State
  setPluginStatus: (pluginId: string, status: PluginStatus) => void
  setPluginError: (pluginId: string, error: string | null) => void
  setPluginVerificationSnapshot: (pluginId: string, snapshot: PluginVerificationSnapshot) => void
  setPluginConfig: (pluginId: string, config: Record<string, unknown>) => void
  updatePluginConfig: (pluginId: string, updates: Record<string, unknown>) => void
  updateLastUsedAt: (pluginId: string) => void
  updatePluginSettings: (updates: Partial<PluginStoreState["pluginSettings"]>) => void
  setPluginDirectory: (pluginDirectory: string) => void
  setGlobalPermissionPolicy: (policy: PluginPermissionPolicy) => void
  setGroupPermissionPolicy: (
    group: keyof PluginStoreState["groupPermissionPolicies"],
    policy: PluginPermissionPolicy
  ) => void
  setRememberedPermissionDecision: (
    pluginId: string,
    permission: PluginPermission,
    decision: PluginPermissionDecision
  ) => void
  clearRememberedPermissionDecision: (pluginId: string, permission: PluginPermission) => void
  addReview: (pluginId: string, review: PluginReview) => void
  getReviews: (pluginId: string) => PluginReview[]

  // Actions - Plugin Registration
  registerPluginHooks: (pluginId: string, hooks: PluginHooks) => void
  registerPluginTool: (pluginId: string, tool: PluginTool) => void
  unregisterPluginTool: (pluginId: string, toolName: string) => void
  registerPluginComponent: (pluginId: string, component: PluginA2UIComponent) => void
  unregisterPluginComponent: (pluginId: string, componentType: string) => void
  registerPluginMode: (pluginId: string, mode: AgentModeConfig) => void
  unregisterPluginMode: (pluginId: string, modeId: string) => void
  registerPluginCommand: (pluginId: string, command: PluginCommand) => void
  unregisterPluginCommand: (pluginId: string, commandId: string) => void

  // Actions - System
  initialize: (pluginDirectory: string) => Promise<void>
  scanPlugins: () => Promise<void>
  getPlugin: (pluginId: string) => Plugin | undefined
  getEnabledPlugins: () => Plugin[]
  getPluginsByCapability: (capability: string) => Plugin[]
  getAllTools: () => PluginTool[]
  getAllComponents: () => PluginA2UIComponent[]
  getAllModes: () => AgentModeConfig[]
  getAllCommands: () => PluginCommand[]

  // Events
  eventListeners: Map<string, Set<(event: PluginSystemEvent) => void>>
  addEventListener: (type: string, listener: (event: PluginSystemEvent) => void) => () => void
  emitEvent: (event: PluginSystemEvent) => void

  // Reset
  reset: () => void
}

interface PluginLifecycleActionOptions {
  viaManager?: boolean
}

interface PluginUninstallOptions extends PluginLifecycleActionOptions {
  skipFileRemoval?: boolean
  rememberRemoval?: boolean
}

interface PluginDiscoveryOptions {
  descriptor?: ExtensionDescriptor
  installRootKind?: PluginInstallRootKind
  compatibilityDiagnostics?: ExtensionCompatibilityDiagnostic[]
}

// =============================================================================
// Initial State
// =============================================================================

const initialState: PluginStoreState & {
  removedPlugins: Record<string, true>
  eventListeners: Map<string, Set<(event: PluginSystemEvent) => void>>
} = {
  removedPlugins: {},
  plugins: {},
  loadOrder: [],
  loading: new Set(),
  errors: {},
  initialized: false,
  pluginDirectory: "",
  pluginSettings: {
    autoScanEnabled: false,
    conflictDetectionEnabled: true,
    notificationsEnabled: true,
    developerModeEnabled: false,
  },
  rememberedPermissions: {},
  globalPermissionPolicy: "ask",
  groupPermissionPolicies: {},
  reviews: {},
  eventListeners: new Map(),
}

const PLUGIN_STORAGE_KEY = "cognia-plugins"

/**
 * The plugin snapshot carries every plugin's full manifest (~0.5 MB with the
 * built-ins), and the store changes dozens of times while plugins discover,
 * load, enable and register tools. Persisting each change re-serialized and
 * re-wrote the whole snapshot on the main thread (468 writes, ~227 MB, in the
 * first seconds of opening /plugins), which is what made the page stutter.
 * Writes are coalesced instead; the account functions below flush or cancel
 * the pending write wherever they read or delete the key directly.
 */
const pluginPersistStorage = persistCoalescedLocalStorage<Partial<PluginState>>({
  skipShallowEqual: true,
})

interface PersistedPluginProjection {
  manifest: PluginManifest
  status: PluginStatus
  source: PluginSource
  path: string
  config: Record<string, unknown>
  verificationSnapshot?: PluginVerificationSnapshot
  lastKnownGoodVerification?: PluginVerificationSnapshot
  installedAt?: Date
  updatedAt?: Date
}

let cachedPersistedPluginsInput: Record<string, Plugin> | null = null
let cachedPersistedPluginsEntryMeta = new Map<
  string,
  {
    manifest: PluginManifest
    persistedStatus: PluginStatus
    source: PluginSource
    path: string
    config: Record<string, unknown>
    verificationSnapshot?: PluginVerificationSnapshot
    lastKnownGoodVerification?: PluginVerificationSnapshot
    installedAt?: Date
    updatedAt?: Date
  }
>()
let cachedPersistedPluginsResult: Record<string, PersistedPluginProjection> = {}

function memoizedPersistedPlugins(
  plugins: Record<string, Plugin>
): Record<string, PersistedPluginProjection> {
  if (plugins === cachedPersistedPluginsInput) return cachedPersistedPluginsResult
  const keys = Object.keys(plugins)
  if (keys.length === cachedPersistedPluginsEntryMeta.size) {
    let same = true
    for (const id of keys) {
      const plugin = plugins[id]
      const prev = cachedPersistedPluginsEntryMeta.get(id)
      if (
        !plugin?.manifest ||
        !prev ||
        prev.manifest !== plugin.manifest ||
        prev.persistedStatus !== normalizePersistedPluginStatus(plugin.status) ||
        prev.source !== plugin.source ||
        prev.path !== plugin.path ||
        prev.config !== plugin.config ||
        prev.verificationSnapshot !== plugin.verificationSnapshot ||
        prev.lastKnownGoodVerification !== plugin.lastKnownGoodVerification ||
        prev.installedAt !== plugin.installedAt ||
        prev.updatedAt !== plugin.updatedAt
      ) {
        same = false
        break
      }
    }
    if (same) {
      cachedPersistedPluginsInput = plugins
      return cachedPersistedPluginsResult
    }
  }

  const nextMeta = new Map<
    string,
    typeof cachedPersistedPluginsEntryMeta extends Map<string, infer V> ? V : never
  >()
  const nextResult: Record<string, PersistedPluginProjection> = {}
  for (const [id, plugin] of Object.entries(plugins)) {
    if (!plugin?.manifest) continue
    const persistedStatus = normalizePersistedPluginStatus(plugin.status)
    nextMeta.set(id, {
      manifest: plugin.manifest,
      persistedStatus,
      source: plugin.source,
      path: plugin.path,
      config: plugin.config,
      verificationSnapshot: plugin.verificationSnapshot,
      lastKnownGoodVerification: plugin.lastKnownGoodVerification,
      installedAt: plugin.installedAt,
      updatedAt: plugin.updatedAt,
    })
    nextResult[id] = {
      manifest:
        plugin.source === "builtin"
          ? slimBuiltinManifestForPersist(plugin.manifest)
          : plugin.manifest,
      status: persistedStatus,
      source: plugin.source,
      path: plugin.path,
      config: plugin.config,
      verificationSnapshot: plugin.verificationSnapshot,
      lastKnownGoodVerification: plugin.lastKnownGoodVerification,
      installedAt: plugin.installedAt,
      updatedAt: plugin.updatedAt,
    }
  }
  cachedPersistedPluginsInput = plugins
  cachedPersistedPluginsEntryMeta = nextMeta
  cachedPersistedPluginsResult = nextResult
  return nextResult
}

/** Write the pending plugin snapshot now (tests, and direct readers of the key). */
export function flushPluginPersistence(): void {
  pluginPersistStorage.flush()
}

export function pluginAccountStorageKey(localAccountId: string): string {
  if (!localAccountId.trim()) throw new Error("Plugin account storage requires an account id.")
  return `cognia-account-${localAccountId}:plugins`
}

/**
 * Map a runtime plugin status to the *resting* status that is safe to persist.
 *
 * Only `installed` and `disabled` are recoverable by the rehydrate → rediscover
 * → activate path: `discoverPlugin` preserves whatever status it finds and the
 * manager only calls `installPlugin` for brand-new entries, so a persisted
 * status that `loadPlugin`/`enablePlugin` reject (`error`, `loaded`, `loading`,
 * `enabling`, `enabled`, `suspended`, …) leaves the plugin permanently stuck
 * after a restart — `loadPlugin` throws "cannot be loaded from status: <x>" on
 * every activation. Collapse everything that isn't an explicit user-disabled
 * intent down to `installed` so the plugin always rehydrates into a loadable
 * state. `disabled` is the one resting status worth preserving (user intent).
 */
export function normalizePersistedPluginStatus(status: PluginStatus): PluginStatus {
  return status === "disabled" ? "disabled" : "installed"
}

function mergeObservedSources(existing: Plugin | undefined, source: PluginSource): PluginSource[] {
  const seen = new Set<PluginSource>()
  const merged: PluginSource[] = []

  for (const entry of existing?.descriptor?.identity.observedSources || []) {
    if (seen.has(entry)) continue
    seen.add(entry)
    merged.push(entry)
  }

  if (existing && !seen.has(existing.source)) {
    seen.add(existing.source)
    merged.push(existing.source)
  }

  if (!seen.has(source)) {
    seen.add(source)
    merged.push(source)
  }

  return merged
}

function withSourceTransitionDiagnostics(
  existing: Plugin | undefined,
  source: PluginSource,
  diagnostics: ExtensionCompatibilityDiagnostic[] = []
): ExtensionCompatibilityDiagnostic[] {
  const nextDiagnostics = [...diagnostics]
  if (!existing || existing.source === source) {
    return nextDiagnostics
  }

  nextDiagnostics.push({
    code: "descriptor.source.transition",
    severity: "warning",
    message: `Plugin source switched from ${existing.source} to ${source}.`,
    hint: "Lifecycle continuity is preserved under canonical plugin identity.",
  })
  return nextDiagnostics
}

async function resolveVerifiedPluginManager(action: string) {
  try {
    const { getPluginManager } = await import("@/lib/plugin/core/manager")
    return getPluginManager()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Verified plugin lifecycle action requires an initialized PluginManager for ${action}: ${message}`
    )
  }
}

// =============================================================================
// Store Implementation
// =============================================================================

function upsertPluginCollectionItem<
  K extends "tools" | "components" | "modes" | "commands",
  T extends NonNullable<Plugin[K]>[number],
>(
  state: PluginState,
  pluginId: string,
  field: K,
  item: T,
  matches: (existing: T) => boolean
): Partial<PluginState> | PluginState {
  const plugin = state.plugins[pluginId]
  if (!plugin) return state
  const current = (plugin[field] ?? []) as T[]
  return {
    plugins: {
      ...state.plugins,
      [pluginId]: { ...plugin, [field]: [...current.filter((x) => !matches(x)), item] },
    },
  }
}

function removePluginCollectionItem<
  K extends "tools" | "components" | "modes" | "commands",
  T extends NonNullable<Plugin[K]>[number],
>(
  state: PluginState,
  pluginId: string,
  field: K,
  matches: (existing: T) => boolean
): Partial<PluginState> | PluginState {
  const plugin = state.plugins[pluginId]
  const current = plugin?.[field] as T[] | undefined
  if (!plugin || !current || !current.some(matches)) return state
  return {
    plugins: {
      ...state.plugins,
      [pluginId]: { ...plugin, [field]: current.filter((x) => !matches(x)) },
    },
  }
}

function buildDiscoveredPluginEntry(args: {
  existing: Plugin | undefined
  manifest: PluginManifest
  source: PluginSource
  path: string
  pluginDirectory: string | undefined
  options?: PluginDiscoveryOptions
  status: PluginStatus
  installedAt?: Date
}): Plugin {
  const { existing, manifest, source, path, pluginDirectory, options, status, installedAt } = args
  const observedSources = mergeObservedSources(existing, source)
  const mergedDiagnostics = withSourceTransitionDiagnostics(
    existing,
    source,
    options?.compatibilityDiagnostics
  )
  const descriptor =
    options?.descriptor ||
    buildExtensionDescriptor({
      manifest,
      source,
      path,
      pluginDirectory,
      installRootKind: options?.installRootKind,
      observedSources,
      compatibilityDiagnostics: mergedDiagnostics,
    })
  return {
    ...existing,
    manifest,
    status,
    source,
    path,
    descriptor,
    resolvedIcon: resolvePluginIcon({
      icon: manifest.icon,
      pluginRoot: path,
      pluginId: manifest.id,
    }),
    config: existing?.config || (manifest.defaultConfig as Record<string, unknown>) || {},
    ...(installedAt ? { installedAt } : {}),
  }
}

export const usePluginStore = create<PluginState>()(
  persist(
    (set, get) => ({
      ...initialState,

      // =====================================================================
      // Plugin Lifecycle Actions
      // =====================================================================

      discoverPlugin: (manifest, source, path, options) => {
        const existing = get().plugins[manifest.id]
        if (
          source === "builtin" &&
          (get().removedPlugins[manifest.id] || (existing && existing.source !== "builtin"))
        )
          return
        const plugin = buildDiscoveredPluginEntry({
          existing,
          manifest,
          source,
          path,
          pluginDirectory: get().pluginDirectory || undefined,
          options,
          status: existing?.status || "discovered",
        })

        set((state) => ({
          plugins: { ...state.plugins, [manifest.id]: plugin },
        }))

        get().emitEvent({ type: "plugin:discovered", pluginId: manifest.id, manifest })
      },

      discoverPluginsBatch: (items) => {
        if (items.length === 0) return
        const stateSnapshot = get()
        const pluginDirectory = stateSnapshot.pluginDirectory || undefined
        const nextPlugins: Record<string, Plugin> = { ...stateSnapshot.plugins }
        let nextRemoved = stateSnapshot.removedPlugins
        let removedMutated = false
        const discoveredEvents: Array<{ pluginId: string; manifest: PluginManifest }> = []
        const installedIds: string[] = []
        let changed = false

        for (const item of items) {
          const { manifest, source, path, options, autoInstall } = item
          const existing = nextPlugins[manifest.id]
          if (
            source === "builtin" &&
            (nextRemoved[manifest.id] || (existing && existing.source !== "builtin"))
          ) {
            continue
          }
          const shouldInstall = Boolean(autoInstall && !existing)
          nextPlugins[manifest.id] = buildDiscoveredPluginEntry({
            existing,
            manifest,
            source,
            path,
            pluginDirectory,
            options,
            status: shouldInstall ? "installed" : (existing?.status ?? "discovered"),
            ...(shouldInstall ? { installedAt: new Date() } : {}),
          })
          discoveredEvents.push({ pluginId: manifest.id, manifest })
          if (shouldInstall) {
            installedIds.push(manifest.id)
            if (manifest.id in nextRemoved) {
              if (!removedMutated) {
                nextRemoved = { ...nextRemoved }
                removedMutated = true
              }
              delete nextRemoved[manifest.id]
            }
          }
          changed = true
        }

        if (!changed) return

        set(() => ({
          plugins: nextPlugins,
          ...(removedMutated ? { removedPlugins: nextRemoved } : {}),
        }))

        const emit = get().emitEvent
        for (const ev of discoveredEvents) {
          emit({ type: "plugin:discovered", pluginId: ev.pluginId, manifest: ev.manifest })
        }
        for (const id of installedIds) {
          emit({ type: "plugin:installed", pluginId: id })
        }
      },

      installPlugin: async (pluginId) => {
        const plugin = get().plugins[pluginId]
        if (!plugin) {
          throw new Error(`Plugin not found: ${pluginId}`)
        }

        set((state) => {
          const { [pluginId]: _removed, ...removedPlugins } = state.removedPlugins
          return {
            plugins: {
              ...state.plugins,
              [pluginId]: { ...plugin, status: "installed", installedAt: new Date() },
            },
            removedPlugins,
          }
        })
        get().emitEvent({ type: "plugin:installed", pluginId })
      },

      loadPlugin: async (pluginId, options) => {
        if (options?.viaManager !== false) {
          const manager = await resolveVerifiedPluginManager("load")
          await manager.loadPlugin(pluginId)
          return
        }

        const plugin = get().plugins[pluginId]
        if (!plugin) {
          throw new Error(`Plugin not found: ${pluginId}`)
        }

        if (
          plugin.status !== "installed" &&
          plugin.status !== "disabled" &&
          plugin.status !== "suspended"
        ) {
          throw new Error(`Plugin ${pluginId} cannot be loaded from status: ${plugin.status}`)
        }

        set((state) => ({
          plugins: {
            ...state.plugins,
            [pluginId]: { ...plugin, status: "loading" },
          },
          loading: new Set([...state.loading, pluginId]),
        }))

        try {
          // Load plugin module - this will be handled by the plugin manager
          // For now, just update status
          set((state) => {
            const newLoading = new Set(state.loading)
            newLoading.delete(pluginId)
            return {
              plugins: {
                ...state.plugins,
                [pluginId]: { ...state.plugins[pluginId], status: "loaded" },
              },
              loading: newLoading,
              loadOrder: [...state.loadOrder.filter((id) => id !== pluginId), pluginId],
            }
          })

          get().emitEvent({ type: "plugin:loaded", pluginId })
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error)
          set((state) => {
            const newLoading = new Set(state.loading)
            newLoading.delete(pluginId)
            return {
              plugins: {
                ...state.plugins,
                [pluginId]: { ...state.plugins[pluginId], status: "error", error: errorMessage },
              },
              loading: newLoading,
              errors: { ...state.errors, [pluginId]: errorMessage },
            }
          })

          get().emitEvent({ type: "plugin:error", pluginId, error: errorMessage })
          throw error
        }
      },

      enablePlugin: async (pluginId, options) => {
        if (options?.viaManager !== false) {
          const manager = await resolveVerifiedPluginManager("enable")
          await manager.enablePlugin(pluginId, "store")
          return
        }

        const plugin = get().plugins[pluginId]
        if (!plugin) {
          throw new Error(`Plugin not found: ${pluginId}`)
        }

        if (plugin.status !== "loaded" && plugin.status !== "disabled") {
          throw new Error(`Plugin ${pluginId} cannot be enabled from status: ${plugin.status}`)
        }

        set((state) => ({
          plugins: {
            ...state.plugins,
            [pluginId]: { ...plugin, status: "enabling" },
          },
        }))

        try {
          const rememberedPermissions = get().rememberedPermissions[pluginId] || {}
          const permissionGuard = getPermissionGuard()
          for (const [permission, decision] of Object.entries(rememberedPermissions)) {
            if (decision === "allow") {
              permissionGuard.grant(pluginId, permission as PluginPermission, { grantedBy: "user" })
              // Persist to the Rust ledger via the flat-arg transport helper
              // (the old inline `{ request: {…} }` shape never deserialized).
              await grantPluginPermission(pluginId, permission, "user").catch(() => undefined)
            }
          }

          set((state) => ({
            plugins: {
              ...state.plugins,
              [pluginId]: {
                ...state.plugins[pluginId],
                status: "enabled",
                enabledAt: new Date(),
                lastUsedAt: Date.now(),
              },
            },
          }))

          get().emitEvent({ type: "plugin:enabled", pluginId })
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error)
          set((state) => ({
            plugins: {
              ...state.plugins,
              [pluginId]: { ...state.plugins[pluginId], status: "error", error: errorMessage },
            },
            errors: { ...state.errors, [pluginId]: errorMessage },
          }))

          get().emitEvent({ type: "plugin:error", pluginId, error: errorMessage })
          throw error
        }
      },

      disablePlugin: async (pluginId, options) => {
        if (options?.viaManager !== false) {
          const manager = await resolveVerifiedPluginManager("disable")
          await manager.disablePlugin(pluginId, "store")
          return
        }

        const plugin = get().plugins[pluginId]
        if (!plugin) {
          throw new Error(`Plugin not found: ${pluginId}`)
        }

        if (plugin.status !== "enabled") {
          throw new Error(`Plugin ${pluginId} cannot be disabled from status: ${plugin.status}`)
        }

        set((state) => ({
          plugins: {
            ...state.plugins,
            [pluginId]: { ...plugin, status: "disabling" },
          },
        }))

        try {
          set((state) => ({
            plugins: {
              ...state.plugins,
              [pluginId]: { ...state.plugins[pluginId], status: "disabled" },
            },
          }))

          get().emitEvent({ type: "plugin:disabled", pluginId })
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error)
          set((state) => ({
            plugins: {
              ...state.plugins,
              [pluginId]: { ...state.plugins[pluginId], status: "error", error: errorMessage },
            },
            errors: { ...state.errors, [pluginId]: errorMessage },
          }))

          get().emitEvent({ type: "plugin:error", pluginId, error: errorMessage })
          throw error
        }
      },

      unloadPlugin: async (pluginId, options) => {
        if (options?.viaManager !== false) {
          const manager = await resolveVerifiedPluginManager("unload")
          await manager.unloadPlugin(pluginId)
          return
        }

        const plugin = get().plugins[pluginId]
        if (!plugin) {
          throw new Error(`Plugin not found: ${pluginId}`)
        }

        // Must disable first if enabled
        if (plugin.status === "enabled") {
          await get().disablePlugin(pluginId, { viaManager: false })
        }

        set((state) => ({
          plugins: {
            ...state.plugins,
            [pluginId]: { ...state.plugins[pluginId], status: "unloading" },
          },
        }))

        try {
          set((state) => ({
            plugins: {
              ...state.plugins,
              [pluginId]: {
                ...state.plugins[pluginId],
                status: "installed",
                hooks: undefined,
                tools: undefined,
                components: undefined,
                modes: undefined,
                commands: undefined,
              },
            },
            loadOrder: state.loadOrder.filter((id) => id !== pluginId),
          }))

          get().emitEvent({ type: "plugin:unloaded", pluginId })
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error)
          set((state) => ({
            plugins: {
              ...state.plugins,
              [pluginId]: { ...state.plugins[pluginId], status: "error", error: errorMessage },
            },
            errors: { ...state.errors, [pluginId]: errorMessage },
          }))

          get().emitEvent({ type: "plugin:error", pluginId, error: errorMessage })
          throw error
        }
      },

      uninstallPlugin: async (pluginId, options) => {
        if (options?.viaManager !== false) {
          const manager = await resolveVerifiedPluginManager("uninstall")
          await manager.uninstallPlugin(pluginId)
          return
        }

        const plugin = get().plugins[pluginId]
        if (!plugin) {
          throw new Error(`Plugin not found: ${pluginId}`)
        }

        // Unload first if loaded
        if (["loaded", "enabled", "disabled"].includes(plugin.status)) {
          await get().unloadPlugin(pluginId, { viaManager: false })
        }

        if (!options?.skipFileRemoval) {
          try {
            await invoke("plugin_uninstall", {
              pluginId,
            })
          } catch (error) {
            throw new Error(
              `Failed to uninstall plugin files: ${error instanceof Error ? error.message : String(error)}`
            )
          }
        }

        set((state) => {
          const { [pluginId]: _, ...remainingPlugins } = state.plugins
          const { [pluginId]: __, ...remainingErrors } = state.errors
          return {
            plugins: remainingPlugins,
            removedPlugins:
              options?.rememberRemoval === false
                ? state.removedPlugins
                : { ...state.removedPlugins, [pluginId]: true as const },
            errors: remainingErrors,
            loadOrder: state.loadOrder.filter((id) => id !== pluginId),
          }
        })

        get().emitEvent({ type: "plugin:uninstalled", pluginId })
      },

      // =====================================================================
      // Plugin State Actions
      // =====================================================================

      setPluginStatus: (pluginId, status) => {
        const current = get().plugins[pluginId]
        if (!current || current.status === status) return
        set((state) => {
          const plugin = state.plugins[pluginId]
          if (!plugin || plugin.status === status) return state
          return {
            plugins: {
              ...state.plugins,
              [pluginId]: { ...plugin, status },
            },
          }
        })
      },

      setPluginError: (pluginId, error) => {
        const currentState = get()
        if (
          error === null &&
          currentState.plugins[pluginId]?.error === undefined &&
          !(pluginId in currentState.errors)
        ) {
          return
        }
        set((state) => {
          const plugin = state.plugins[pluginId]
          if (error === null) {
            const { [pluginId]: _, ...remainingErrors } = state.errors
            return {
              ...(plugin
                ? {
                    plugins: {
                      ...state.plugins,
                      [pluginId]: { ...plugin, error: undefined },
                    },
                  }
                : {}),
              errors: remainingErrors,
            }
          }
          return {
            ...(plugin
              ? {
                  plugins: {
                    ...state.plugins,
                    [pluginId]: { ...plugin, status: "error", error },
                  },
                }
              : {}),
            errors: { ...state.errors, [pluginId]: error },
          }
        })
      },

      setPluginVerificationSnapshot: (pluginId, snapshot) => {
        set((state) => {
          const plugin = state.plugins[pluginId]
          if (!plugin) return state

          const isSuccessfulSnapshot =
            snapshot.lastFailureAt === undefined ||
            snapshot.lastSuccessfulAt === snapshot.lastVerifiedAt

          const nextPlugin: Plugin = {
            ...plugin,
            verificationSnapshot: snapshot,
            lastKnownGoodVerification: isSuccessfulSnapshot
              ? snapshot
              : plugin.lastKnownGoodVerification,
          }

          return {
            plugins: {
              ...state.plugins,
              [pluginId]: nextPlugin,
            },
          }
        })
      },

      setPluginConfig: (pluginId, config) => {
        let updated = false
        set((state) => {
          const plugin = state.plugins[pluginId]
          if (!plugin) return state
          updated = true
          return {
            plugins: {
              ...state.plugins,
              [pluginId]: { ...plugin, config },
            },
          }
        })
        if (!updated) return

        const plugin = get().plugins[pluginId]
        if (plugin?.hooks?.onConfigChange) {
          // The store holds the saved form; the plugin reads secrets and its
          // person-typed `$ENV:` references resolved.
          plugin.hooks.onConfigChange(resolvePluginRuntimeConfig(pluginId, plugin.manifest, config))
        }

        get().emitEvent({ type: "plugin:config-changed", pluginId, config })
      },

      updatePluginConfig: (pluginId, updates) => {
        const plugin = get().plugins[pluginId]
        if (!plugin) return

        const newConfig = { ...plugin.config, ...updates }
        get().setPluginConfig(pluginId, newConfig)
      },

      updateLastUsedAt: (pluginId) => {
        if (!get().plugins[pluginId]) return
        pluginLastUsedAtRegistry.set(pluginId, Date.now())
      },

      updatePluginSettings: (updates) => {
        set((state) => ({
          pluginSettings: { ...state.pluginSettings, ...updates },
        }))
      },

      setPluginDirectory: (pluginDirectory) => {
        set({ pluginDirectory })
      },

      setGlobalPermissionPolicy: (policy) => {
        set({ globalPermissionPolicy: policy })
      },

      setGroupPermissionPolicy: (group, policy) => {
        set((state) => ({
          groupPermissionPolicies: {
            ...state.groupPermissionPolicies,
            [group]: policy,
          },
        }))
      },

      setRememberedPermissionDecision: (pluginId, permission, decision) => {
        set((state) => ({
          rememberedPermissions: {
            ...state.rememberedPermissions,
            [pluginId]: {
              ...(state.rememberedPermissions[pluginId] || {}),
              [permission]: decision,
            },
          },
        }))
      },

      clearRememberedPermissionDecision: (pluginId, permission) => {
        set((state) => {
          const current = { ...(state.rememberedPermissions[pluginId] || {}) }
          delete current[permission]

          const nextRememberedPermissions = { ...state.rememberedPermissions }
          if (Object.keys(current).length === 0) {
            delete nextRememberedPermissions[pluginId]
          } else {
            nextRememberedPermissions[pluginId] = current
          }

          return {
            rememberedPermissions: nextRememberedPermissions,
          }
        })
      },

      addReview: (pluginId, review) => {
        set((state) => ({
          reviews: {
            ...state.reviews,
            [pluginId]: [review, ...(state.reviews[pluginId] || [])].slice(0, 50),
          },
        }))
      },

      getReviews: (pluginId) => {
        return get().reviews[pluginId] || []
      },

      // =====================================================================
      // Plugin Registration Actions
      // =====================================================================

      registerPluginHooks: (pluginId, hooks) => {
        set((state) => {
          const plugin = state.plugins[pluginId]
          if (!plugin) return state
          return {
            plugins: {
              ...state.plugins,
              [pluginId]: { ...plugin, hooks },
            },
          }
        })
      },

      registerPluginTool: (pluginId, tool) => {
        set((state) =>
          upsertPluginCollectionItem(state, pluginId, "tools", tool, (t) => t.name === tool.name)
        )
      },

      unregisterPluginTool: (pluginId, toolName) => {
        set((state) =>
          removePluginCollectionItem(state, pluginId, "tools", (t) => t.name === toolName)
        )
      },

      registerPluginComponent: (pluginId, component) => {
        set((state) =>
          upsertPluginCollectionItem(
            state,
            pluginId,
            "components",
            component,
            (c) => c.type === component.type
          )
        )
      },

      unregisterPluginComponent: (pluginId, componentType) => {
        set((state) =>
          removePluginCollectionItem(state, pluginId, "components", (c) => c.type === componentType)
        )
      },

      registerPluginMode: (pluginId, mode) => {
        set((state) =>
          upsertPluginCollectionItem(state, pluginId, "modes", mode, (m) => m.id === mode.id)
        )
      },

      unregisterPluginMode: (pluginId, modeId) => {
        set((state) => removePluginCollectionItem(state, pluginId, "modes", (m) => m.id === modeId))
      },

      registerPluginCommand: (pluginId, command) => {
        set((state) =>
          upsertPluginCollectionItem(
            state,
            pluginId,
            "commands",
            command,
            (c) => c.id === command.id
          )
        )
      },

      unregisterPluginCommand: (pluginId, commandId) => {
        set((state) =>
          removePluginCollectionItem(state, pluginId, "commands", (c) => c.id === commandId)
        )
      },

      // =====================================================================
      // System Actions
      // =====================================================================

      initialize: async (pluginDirectory) => {
        set({ pluginDirectory, initialized: true })
        // Hydrate persisted plugin-policy (governance / signature /
        // autoUpdate) into the runtime singletons so behavior is
        // consistent with what the Settings → Plugins → Policy panel
        // shows. Done lazily to avoid pulling the manager into the store
        // module's static graph.
        try {
          const { applyPluginPolicyToRuntime } = await import("@/lib/plugin/core/policy-runtime")
          applyPluginPolicyToRuntime(readPersistedPluginPolicy())
        } catch (error) {
          log.debug("Plugin policy hydration skipped:", {
            message: error instanceof Error ? error.message : String(error),
          })
        }
      },

      scanPlugins: async () => {
        const { pluginDirectory } = get()
        if (!pluginDirectory) return

        try {
          const results = await invoke<
            Array<{
              manifest: PluginManifest
              path: string
              source?: PluginSource
              installRootKind?: PluginInstallRootKind
              compatibilityDiagnostics?: ExtensionCompatibilityDiagnostic[]
            }>
          >("plugin_scan_directory", {
            directory: pluginDirectory,
          })

          const governanceMode = resolvePluginPointGovernanceMode()
          const validResults =
            results.length === 0
              ? []
              : await import("@/lib/plugin/core/validation").then(({ validatePluginManifest }) =>
                  results.filter((r) => {
                    const validation = validatePluginManifest(r.manifest, { governanceMode })
                    return validation.valid
                  })
                )

          set((state) => {
            const nextPlugins = { ...state.plugins }

            for (const entry of validResults) {
              const { manifest, path } = entry
              const source = entry.source || "local"
              const existing = nextPlugins[manifest.id]
              nextPlugins[manifest.id] = buildDiscoveredPluginEntry({
                existing,
                manifest,
                source,
                path,
                pluginDirectory,
                options: {
                  installRootKind: entry.installRootKind,
                  compatibilityDiagnostics: entry.compatibilityDiagnostics,
                },
                status: existing ? existing.status : "installed",
                ...(!existing ? { installedAt: new Date() } : {}),
              })
            }

            return {
              plugins: nextPlugins,
            }
          })
        } catch (error) {
          log.error("Failed to scan plugins", error as Error)
        }
      },

      getPlugin: (pluginId) => {
        return get().plugins[pluginId]
      },

      getEnabledPlugins: () => {
        return Object.values(get().plugins).filter((p) => p.status === "enabled")
      },

      getPluginsByCapability: (capability) => {
        return Object.values(get().plugins).filter(
          (p) => p.status === "enabled" && p.manifest.capabilities.includes(capability as never)
        )
      },

      getAllTools: () => {
        const enabledPlugins = get().getEnabledPlugins()
        return enabledPlugins.flatMap((p) => p.tools || [])
      },

      getAllComponents: () => {
        const enabledPlugins = get().getEnabledPlugins()
        return enabledPlugins.flatMap((p) => p.components || [])
      },

      getAllModes: () => {
        const enabledPlugins = get().getEnabledPlugins()
        return enabledPlugins.flatMap((p) => p.modes || [])
      },

      getAllCommands: () => {
        const enabledPlugins = get().getEnabledPlugins()
        return enabledPlugins.flatMap((p) => p.commands || [])
      },

      // =====================================================================
      // Event System
      // =====================================================================

      addEventListener: (type, listener) => {
        const listeners = get().eventListeners
        if (!listeners.has(type)) {
          listeners.set(type, new Set())
        }
        listeners.get(type)!.add(listener)

        // Return unsubscribe function
        return () => {
          const typeListeners = listeners.get(type)
          if (typeListeners) {
            typeListeners.delete(listener)
          }
        }
      },

      emitEvent: (event) => {
        const listeners = get().eventListeners

        // Emit to specific type listeners
        const typeListeners = listeners.get(event.type)
        if (typeListeners) {
          typeListeners.forEach((listener) => listener(event))
        }

        // Emit to wildcard listeners
        const wildcardListeners = listeners.get("*")
        if (wildcardListeners) {
          wildcardListeners.forEach((listener) => listener(event))
        }
      },

      // =====================================================================
      // Reset
      // =====================================================================

      reset: () => {
        pluginLastUsedAtRegistry.clear()
        set({
          ...initialState,
          eventListeners: new Map(),
        })
      },
    }),
    {
      name: PLUGIN_STORAGE_KEY,
      version: 2,
      storage: pluginPersistStorage,
      partialize: (state) => ({
        // Only persist essential plugin state; memoized per plugin's persisted
        // fields so transient loading/registration updates skip serialization.
        removedPlugins: state.removedPlugins,
        plugins: memoizedPersistedPlugins(state.plugins) as unknown as Record<string, Plugin>,
        pluginDirectory: state.pluginDirectory,
        pluginSettings: state.pluginSettings,
        rememberedPermissions: state.rememberedPermissions,
        globalPermissionPolicy: state.globalPermissionPolicy,
        groupPermissionPolicies: state.groupPermissionPolicies,
        reviews: state.reviews,
      }),
      merge: (persistedState, currentState) => {
        const persisted = persistedState as Partial<PluginState> | undefined
        return {
          ...currentState,
          ...persisted,
          pluginSettings: {
            ...currentState.pluginSettings,
            ...(persisted?.pluginSettings || {}),
          },
          rememberedPermissions: {
            ...currentState.rememberedPermissions,
            ...(persisted?.rememberedPermissions || {}),
          },
          globalPermissionPolicy:
            persisted?.globalPermissionPolicy || currentState.globalPermissionPolicy,
          groupPermissionPolicies: {
            ...currentState.groupPermissionPolicies,
            ...(persisted?.groupPermissionPolicies || {}),
          },
          reviews: {
            ...currentState.reviews,
            ...(persisted?.reviews || {}),
          },
          // Ensure non-serializable fields are always proper types after hydration
          loading: new Set<string>(),
          eventListeners: new Map<string, Set<(event: PluginSystemEvent) => void>>(),
          // Merge plugins from persisted state, keeping current state's runtime fields
          plugins: {
            ...currentState.plugins,
            ...(persisted?.plugins || {}),
          },
        }
      },
    }
  )
)

// Interceptor liveness and dispatch trust read plugin rows through this port
// (lib/plugin/registries/plugin-liveness.ts), which the plugin contract owns.
installPluginRecordReader((pluginId) => usePluginStore.getState().plugins[pluginId])
// Quick actions and tray items reach slash lines, manifest commands and the
// shortcut rail through the contract's dispatch port; every plugin that can
// register one is loaded through this store.
installHostPluginDispatch()

const pluginAccountLifecycle = createAccountScopedPersistLifecycle<PluginState>({
  baseKey: PLUGIN_STORAGE_KEY,
  keyForAccount: pluginAccountStorageKey,
  store: usePluginStore,
  storage: pluginPersistStorage,
  readState: readPluginAccountState,
  resetState: () => ({ ...initialState, eventListeners: new Map() }),
  onPurge: purgePluginAccountData,
})

/** Select the persisted plugin policy for one LocalProfile. */
export const activatePluginAccountStorage = pluginAccountLifecycle.activate
export const clearPluginAccountStorage = pluginAccountLifecycle.clear
export const purgePluginAccountStorage = pluginAccountLifecycle.purge

function readPluginAccountState(storageKey: string): Partial<PluginState> {
  const persisted = readPersistedStorageState<Partial<PluginState>>(storageKey)
  if (!persisted || typeof persisted !== "object") {
    return { ...initialState, eventListeners: new Map() }
  }
  const plugins = Object.fromEntries(
    Object.entries(persisted.plugins ?? {}).map(([id, plugin]) => [
      id,
      { ...plugin, status: normalizePersistedPluginStatus(plugin.status) },
    ])
  )
  return {
    ...initialState,
    ...persisted,
    plugins,
    pluginSettings: { ...initialState.pluginSettings, ...(persisted.pluginSettings ?? {}) },
    rememberedPermissions: { ...(persisted.rememberedPermissions ?? {}) },
    groupPermissionPolicies: { ...(persisted.groupPermissionPolicies ?? {}) },
    reviews: { ...(persisted.reviews ?? {}) },
    loading: new Set(),
    eventListeners: new Map(),
  }
}

// =============================================================================
// Selectors
// =============================================================================

export const selectPlugin = (pluginId: string) => (state: PluginState) => state.plugins[pluginId]

export const selectEnabledPlugins = (state: PluginState) =>
  Object.values(state.plugins).filter((p) => p.status === "enabled")

export const selectPluginsByStatus = (status: PluginStatus) => (state: PluginState) =>
  Object.values(state.plugins).filter((p) => p.status === status)

export const selectPluginConfig = (pluginId: string) => (state: PluginState) =>
  state.plugins[pluginId]?.config

export const selectAllPluginTools = (state: PluginState) =>
  Object.values(state.plugins)
    .filter((p) => p.status === "enabled")
    .flatMap((p) => p.tools || [])

export const selectAllPluginComponents = (state: PluginState) =>
  Object.values(state.plugins)
    .filter((p) => p.status === "enabled")
    .flatMap((p) => p.components || [])

export const selectAllPluginModes = (state: PluginState) =>
  Object.values(state.plugins)
    .filter((p) => p.status === "enabled")
    .flatMap((p) => p.modes || [])

registerAccountStorageLifecycle({
  id: "plugin-store",
  activate: activatePluginAccountStorage,
  clear: clearPluginAccountStorage,
  purge: purgePluginAccountStorage,
})
