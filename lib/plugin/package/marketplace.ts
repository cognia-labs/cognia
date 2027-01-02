/**
 * Plugin Marketplace Infrastructure
 *
 * Provides plugin discovery, installation, update, and dependency management.
 */

import type {
  ExtensionDescriptor,
  PluginManifest,
  PluginResolvedIcon,
  PluginSource,
} from "@cognia/plugin-contract/types/plugin/index"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { isTauri } from "@/lib/native/utils"
import { loggers } from "../core/logger"
import { buildExtensionDescriptor } from "../core/descriptor"
import { validatePluginManifest } from "../core/validation"
import { recordInstallOrigin } from "@/lib/plugin/origin/install-origin"
import type { CogpackProvenance } from "@cognia/plugin-contract/types/plugin/plugin-cogset"
import { PluginInstallCancelledError } from "../lifecycle/install-cancellation"
import { compareVersions, satisfiesConstraint } from "./dependency-resolver"
import { configuredPluginRegistryUrl } from "./registry-url"
import { resolvePluginIcon } from "../utils/icon"

// =============================================================================
// Types
// =============================================================================

/**
 * Plugin registry entry
 */
export interface PluginRegistryEntry {
  id: string
  name: string
  description: string
  author: string
  version: string
  latestVersion: string
  repository?: string
  homepage?: string
  downloads: number
  rating: number
  ratingCount: number
  tags: string[]
  categories: string[]
  manifest: PluginManifest
  publishedAt: Date
  updatedAt: Date
  verified: boolean
  featured: boolean
  downloadUrl?: string
  checksum?: string
  icon?: string
  resolvedIcon?: PluginResolvedIcon
  source?: PluginSource | "marketplace"
  descriptor?: ExtensionDescriptor
}

/**
 * Plugin search options
 */
export interface PluginSearchOptions {
  query?: string
  category?: string
  tags?: string[]
  sortBy?: "downloads" | "rating" | "updated" | "name"
  sortOrder?: "asc" | "desc"
  verified?: boolean
  featured?: boolean
  limit?: number
  offset?: number
}

/**
 * Plugin search result
 */
export interface PluginSearchResult {
  plugins: PluginRegistryEntry[]
  total: number
  hasMore: boolean
}

/**
 * Plugin version info
 */
export interface PluginVersionInfo {
  version: string
  changelog?: string
  publishedAt: Date
  minAppVersion?: string
  downloadUrl: string
  /** Lowercase hex SHA-256 of the archive — integrity, verified host-side. */
  checksum?: string
  /** Hex Ed25519 signature over the `<id>:<ver>:<bytes>` digest — provenance. */
  signature?: string
  /** Hex Ed25519 public key the signature was produced with. */
  publicKey?: string
}

/**
 * Plugin dependency
 */
export interface PluginDependency {
  id: string
  version: string
  optional: boolean
}

/**
 * Dependency resolution result
 */
export interface DependencyResolutionResult {
  resolved: boolean
  dependencies: PluginDependency[]
  conflicts: { pluginId: string; required: string; available: string }[]
  missing: string[]
}

/**
 * Installation progress
 */
export interface InstallationProgress {
  pluginId: string
  stage:
    | "downloading"
    | "extracting"
    | "installing"
    | "configuring"
    | "complete"
    | "error"
    | "copy"
    | "validate"
    | "register"
    | "done"
  progress: number
  message: string
  error?: string
}

/** What the host needs to commit, finalize or discard a staged package. */
export interface StagedPluginTransaction {
  transactionId: string
  pluginId: string
  version: string
}

export interface StagedPluginUpdate extends StagedPluginTransaction {
  stagedPath: string
  manifest: PluginManifest
  sizeBytes: number
}

export type MarketplaceErrorCategory =
  | "network"
  | "auth"
  | "rate_limit"
  | "validation"
  | "unsupported_env"
  | "install_conflict"
  | "signature_invalid"
  | "unknown"

export interface MarketplaceOperationError {
  category: MarketplaceErrorCategory
  message: string
  retryable: boolean
  code?: string
  status?: number
}

export interface PluginInstallResult {
  success: boolean
  descriptor?: ExtensionDescriptor
  error?: string
  errorCategory?: MarketplaceErrorCategory
  retryable?: boolean
  /** The caller's `signal` stopped the install before its commit; nothing changed. */
  cancelled?: true
}

type InstallOperation = "install" | "update"

// =============================================================================
// Plugin Marketplace Client
// =============================================================================

/**
 * Marketplace configuration
 */
export interface MarketplaceConfig {
  /** The registry's base URL, or null when this build has none (`registry-url.ts`). */
  registryUrl: string | null
  cacheTimeout: number
  verifySignatures: boolean
}

const DEFAULT_CONFIG: Omit<MarketplaceConfig, "registryUrl"> = {
  cacheTimeout: 300000, // 5 minutes
  verifySignatures: true,
}

const MAX_CACHE_SIZE = 100

// Negative-cache TTL for `getPlugin` lookups that fail or 404. Kept short so a
// recovering registry / newly-published plugin is picked up quickly, but long
// enough to collapse the burst of identical lookups that a single "Check for
// updates" / Sync fires (one per installed plugin) into a single network hit.
const NEGATIVE_CACHE_TTL = 60_000

const RETRYABLE_CATEGORIES = new Set<MarketplaceErrorCategory>(["network", "rate_limit"])

function parseDate(value: unknown): Date {
  if (value instanceof Date) return value
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return new Date(0)
}

function normalizeRegistryEntry(raw: unknown): PluginRegistryEntry {
  const entry = (raw || {}) as Record<string, unknown>
  const rawIcon =
    typeof entry.icon === "string"
      ? entry.icon
      : typeof (entry.manifest as Record<string, unknown> | undefined)?.icon === "string"
        ? String((entry.manifest as Record<string, unknown>).icon)
        : undefined
  return {
    id: String(entry.id || ""),
    name: String(entry.name || ""),
    description: String(entry.description || ""),
    author: String(entry.author || ""),
    version: String(entry.version || "0.0.0"),
    latestVersion: String(entry.latestVersion || entry.latest_version || entry.version || "0.0.0"),
    repository: typeof entry.repository === "string" ? entry.repository : undefined,
    homepage: typeof entry.homepage === "string" ? entry.homepage : undefined,
    downloads: Number(entry.downloads || 0),
    rating: Number(entry.rating || 0),
    ratingCount: Number(entry.ratingCount || entry.rating_count || 0),
    tags: Array.isArray(entry.tags) ? entry.tags.map(String) : [],
    categories: Array.isArray(entry.categories) ? entry.categories.map(String) : [],
    manifest: (entry.manifest || {}) as PluginManifest,
    publishedAt: parseDate(entry.publishedAt || entry.published_at),
    updatedAt: parseDate(entry.updatedAt || entry.updated_at),
    verified: Boolean(entry.verified),
    featured: Boolean(entry.featured),
    downloadUrl:
      typeof entry.downloadUrl === "string"
        ? entry.downloadUrl
        : typeof entry.download_url === "string"
          ? entry.download_url
          : undefined,
    checksum: typeof entry.checksum === "string" ? entry.checksum : undefined,
    icon: rawIcon,
    resolvedIcon:
      (entry.resolvedIcon as PluginResolvedIcon | undefined) ||
      resolvePluginIcon({ icon: rawIcon }),
    source:
      typeof entry.source === "string"
        ? (entry.source as PluginRegistryEntry["source"])
        : "marketplace",
    descriptor: entry.descriptor as ExtensionDescriptor | undefined,
  }
}

function normalizeLocalPath(basePath: string, child: string): string {
  return `${basePath.replace(/[\\/]+$/, "")}/${child}`.replace(
    /\//g,
    basePath.includes("\\") ? "\\" : "/"
  )
}

function createLocalRegistryEntry(
  manifest: PluginManifest,
  pluginPath: string,
  installedVersion?: string,
  icon?: string,
  resolvedIcon?: PluginResolvedIcon
): PluginRegistryEntry {
  const localVersion = manifest.version || "0.0.0"
  const currentVersion =
    installedVersion && compareVersions(installedVersion, localVersion) <= 0
      ? installedVersion
      : localVersion

  return {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description || "",
    author: typeof manifest.author === "object" ? manifest.author?.name || "" : "",
    version: currentVersion,
    latestVersion: localVersion,
    repository: manifest.repository,
    homepage: manifest.homepage,
    downloads: 0,
    rating: 0,
    ratingCount: 0,
    tags: Array.isArray(manifest.keywords) ? manifest.keywords : [],
    categories: [...(manifest.capabilities || [])],
    manifest,
    publishedAt: new Date(0),
    updatedAt: new Date(),
    verified: false,
    featured: false,
    icon,
    resolvedIcon,
    source: "local",
    descriptor: buildExtensionDescriptor({
      manifest,
      source: "local",
      path: pluginPath,
      pluginDirectory: pluginPath,
      installRootKind: "installed",
    }),
  }
}

export class LocalPluginSource {
  async scan(
    pluginDirectory: string,
    installedPlugins: { id: string; version: string }[] = []
  ): Promise<PluginRegistryEntry[]> {
    if (!pluginDirectory || !isTauri()) {
      return []
    }

    try {
      const { exists, readDir, readTextFile } = await import("@tauri-apps/plugin-fs")
      const directoryExists = await exists(pluginDirectory).catch(() => false)
      if (!directoryExists) {
        loggers.marketplace.info(`Local plugin directory not available: ${pluginDirectory}`)
        return []
      }

      const installedVersions = new Map(
        installedPlugins.map((plugin) => [plugin.id, plugin.version])
      )
      const entries = await readDir(pluginDirectory)
      const results: PluginRegistryEntry[] = []

      for (const entry of entries) {
        if (!entry?.isDirectory) {
          continue
        }

        const entryPath = normalizeLocalPath(pluginDirectory, entry.name)

        const manifestCandidates = [
          normalizeLocalPath(entryPath, "plugin.json"),
          normalizeLocalPath(entryPath, "manifest.json"),
          normalizeLocalPath(entryPath, "package.json"),
        ]

        let manifestPath: string | null = null
        for (const candidate of manifestCandidates) {
          if (await exists(candidate).catch(() => false)) {
            manifestPath = candidate
            break
          }
        }

        if (!manifestPath) {
          continue
        }

        try {
          const rawManifest = await readTextFile(manifestPath)
          const manifest = JSON.parse(rawManifest) as PluginManifest
          const validation = validatePluginManifest(manifest)
          if (!validation.valid) {
            loggers.marketplace.warn(
              `Skipping invalid local plugin manifest at ${manifestPath}: ${validation.errors.join(", ")}`
            )
            continue
          }

          // Local directory scan previews can live outside the host's installed
          // `state.plugin_dir`, so omit `pluginId` here to avoid rejecting them
          // at the installed-plugin containment check.
          let resolvedIcon = resolvePluginIcon({
            icon: manifest.icon,
            pluginRoot: entryPath,
          })
          if (resolvedIcon?.kind === "image" && resolvedIcon.transport === "file") {
            const iconExists = await exists(resolvedIcon.src).catch(() => false)
            if (!iconExists) {
              resolvedIcon = {
                kind: "fallback",
                original: manifest.icon,
                reason: "missing",
              }
            }
          }

          results.push(
            createLocalRegistryEntry(
              manifest,
              entryPath,
              installedVersions.get(manifest.id),
              manifest.icon,
              resolvedIcon
            )
          )
        } catch (error) {
          loggers.marketplace.warn(
            `Skipping unreadable local plugin at ${entryPath}:`,
            error as Error
          )
        }
      }

      return results
    } catch (error) {
      loggers.marketplace.warn(
        `Failed to scan local plugin source ${pluginDirectory}:`,
        error as Error
      )
      return []
    }
  }
}

function normalizeVersionInfo(raw: unknown): PluginVersionInfo {
  const value = (raw || {}) as Record<string, unknown>
  return {
    version: String(value.version || "0.0.0"),
    changelog: typeof value.changelog === "string" ? value.changelog : undefined,
    publishedAt: parseDate(value.publishedAt || value.published_at),
    minAppVersion:
      typeof value.minAppVersion === "string"
        ? value.minAppVersion
        : typeof value.min_app_version === "string"
          ? value.min_app_version
          : undefined,
    downloadUrl: String(value.downloadUrl || value.download_url || ""),
    checksum: typeof value.checksum === "string" ? value.checksum : undefined,
    signature: typeof value.signature === "string" ? value.signature : undefined,
    publicKey:
      typeof value.publicKey === "string"
        ? value.publicKey
        : typeof value.public_key === "string"
          ? value.public_key
          : undefined,
  }
}

function categoryFromStatus(status: number): MarketplaceErrorCategory {
  if (status === 401 || status === 403) return "auth"
  if (status === 429) return "rate_limit"
  if (status === 400 || status === 404 || status === 422) return "validation"
  if (status === 409) return "install_conflict"
  if (status >= 500) return "network"
  return "unknown"
}

function categoryFromMessage(message: string): MarketplaceErrorCategory {
  const lower = message.toLowerCase()
  if (lower.includes("not supported") || lower.includes("desktop app")) return "unsupported_env"
  if (lower.includes("unauthorized") || lower.includes("forbidden") || lower.includes("auth")) {
    return "auth"
  }
  if (lower.includes("429") || lower.includes("rate")) return "rate_limit"
  if (
    lower.includes("network") ||
    lower.includes("timeout") ||
    lower.includes("econn") ||
    lower.includes("enotfound") ||
    lower.includes("proxy request failed") ||
    lower.includes("failed to fetch")
  ) {
    return "network"
  }
  // Host-side integrity failures from `plugin_download_version`
  // ("archive checksum mismatch", "archive signature verification failed",
  // "signature required by policy", "signature is incomplete").
  if (lower.includes("checksum") || lower.includes("signature")) {
    return "signature_invalid"
  }
  if (
    lower.includes("invalid") ||
    lower.includes("validation") ||
    lower.includes("not found") ||
    lower.includes("bad request")
  ) {
    return "validation"
  }
  if (lower.includes("conflict") || lower.includes("already exists")) return "install_conflict"
  return "unknown"
}

export function normalizeOperationError(
  error: unknown,
  fallbackMessage: string,
  status?: number
): MarketplaceOperationError {
  const message = error instanceof Error ? error.message : String(error || fallbackMessage)
  const statusCategory = typeof status === "number" ? categoryFromStatus(status) : null
  const category = statusCategory || categoryFromMessage(message)
  return {
    category,
    message,
    retryable: RETRYABLE_CATEGORIES.has(category),
    status,
  }
}

/**
 * Plugin Marketplace Client
 */
export class PluginMarketplace {
  readonly supportsTransactionalConfig = true

  private config: MarketplaceConfig
  private cache: Map<string, { data: unknown; timestamp: number }> = new Map()
  // Remembers recently-failed `getPlugin` keys (value = expiry timestamp) so a
  // burst of update checks against an unreachable registry doesn't re-fetch and
  // re-log the same failure once per installed plugin, every check.
  private missCache = new Map<string, { expires: number; error?: Error }>()
  private installListeners: Map<string, (progress: InstallationProgress) => void> = new Map()
  /** Searches on the wire, so views asking the same question share one request. */
  private readonly inFlightSearches = new Map<string, Promise<PluginSearchResult>>()
  /** Bumped by `clearCache`: an answer requested before it must not be cached after it. */
  private cacheGeneration = 0

  constructor(config: Partial<MarketplaceConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, registryUrl: configuredPluginRegistryUrl(), ...config }
  }

  /**
   * Strict search for plugins.
   * Throws on transport or HTTP failures. Without a registry there is nothing
   * to search, which is an empty answer and not a failure.
   */
  async searchPluginsStrict(options: PluginSearchOptions = {}): Promise<PluginSearchResult> {
    if (!this.config.registryUrl) return { plugins: [], total: 0, hasMore: false }
    const cacheKey = `search:${JSON.stringify(options)}`
    const cached = this.getFromCache<PluginSearchResult>(cacheKey)
    if (cached) return cached
    const inFlight = this.inFlightSearches.get(cacheKey)
    if (inFlight) return inFlight

    const request = this.fetchSearch(options, cacheKey).finally(() => {
      if (this.inFlightSearches.get(cacheKey) === request) this.inFlightSearches.delete(cacheKey)
    })
    this.inFlightSearches.set(cacheKey, request)
    return request
  }

  private async fetchSearch(
    options: PluginSearchOptions,
    cacheKey: string
  ): Promise<PluginSearchResult> {
    const generation = this.cacheGeneration
    const params = new URLSearchParams()
    if (options.query) params.set("q", options.query)
    if (options.category) params.set("category", options.category)
    if (options.tags?.length) params.set("tags", options.tags.join(","))
    if (options.sortBy) params.set("sort", options.sortBy)
    if (options.sortOrder) params.set("order", options.sortOrder)
    if (options.verified !== undefined) params.set("verified", String(options.verified))
    if (options.featured !== undefined) params.set("featured", String(options.featured))
    if (options.limit) params.set("limit", String(options.limit))
    if (options.offset) params.set("offset", String(options.offset))

    let response: Response
    try {
      response = await proxyFetch(`${this.config.registryUrl}/plugins?${params}`)
    } catch (error) {
      throw normalizeOperationError(error, "Failed to search plugins")
    }

    if (!response.ok) {
      throw normalizeOperationError(
        new Error(`Failed to search plugins: HTTP ${response.status}`),
        "Failed to search plugins",
        response.status
      )
    }

    const payload = await response.json()
    const rawPlugins = Array.isArray(payload?.plugins) ? payload.plugins : []
    const total = Number(payload?.total || 0)
    const declaredMore = payload?.hasMore ?? payload?.has_more
    const result: PluginSearchResult = {
      plugins: rawPlugins.map(normalizeRegistryEntry),
      total,
      hasMore:
        declaredMore === undefined
          ? (options.offset ?? 0) + rawPlugins.length < total
          : Boolean(declaredMore),
    }
    this.setCache(cacheKey, result, generation)
    return result
  }

  /**
   * Search for plugins.
   * Returns empty result on errors for backwards compatibility.
   */
  async searchPlugins(options: PluginSearchOptions = {}): Promise<PluginSearchResult> {
    try {
      return await this.searchPluginsStrict(options)
    } catch (error) {
      loggers.marketplace.error("Search failed:", error as Error)
      return { plugins: [], total: 0, hasMore: false }
    }
  }

  /**
   * Get plugin details
   */
  async getPlugin(
    pluginId: string,
    options: { strict?: boolean } = {}
  ): Promise<PluginRegistryEntry | null> {
    if (!this.config.registryUrl) return null
    const cacheKey = `plugin:${pluginId}`
    const cached = this.getFromCache<PluginRegistryEntry>(cacheKey)
    if (cached) return cached

    // A recent failure short-circuits: without this a single "Check for
    // updates" re-fetches every installed plugin against a possibly-unreachable
    // registry and floods the console with one error apiece — every check.
    const miss = this.missCache.get(cacheKey)
    if (miss && Date.now() <= miss.expires) {
      if (options.strict && miss.error) throw miss.error
      return null
    }
    this.missCache.delete(cacheKey)

    const generation = this.cacheGeneration
    let response: Response
    try {
      response = await proxyFetch(`${this.config.registryUrl}/plugins/${pluginId}`)
    } catch (error) {
      // An unreachable registry (offline, or web/dev where the hosted registry
      // isn't proxied) is an expected degraded state, not an application error.
      // Log at debug with the message string — the raw Error serializes to `{}`
      // — and remember the miss so we stop retrying on every subsequent check.
      loggers.marketplace.debug("Get plugin failed", {
        pluginId,
        error: error instanceof Error ? error.message : String(error),
      })
      const failure = error instanceof Error ? error : new Error(String(error))
      this.rememberMiss(cacheKey, generation, failure)
      if (options.strict) throw failure
      return null
    }

    if (!response.ok) {
      if (response.status !== 404) {
        loggers.marketplace.warn("Get plugin failed", { pluginId, status: response.status })
      }
      const failure =
        response.status === 404
          ? undefined
          : new Error(`Failed to get plugin: HTTP ${response.status}`)
      this.rememberMiss(cacheKey, generation, failure)
      if (options.strict && failure) throw failure
      return null
    }

    const plugin = normalizeRegistryEntry(await response.json())
    this.setCache(cacheKey, plugin, generation)
    return plugin
  }

  /**
   * Get available versions for a plugin.
   * Uses compatibility command in desktop mode when available.
   */
  async getVersions(
    pluginId: string,
    options: { strict?: boolean } = {}
  ): Promise<PluginVersionInfo[]> {
    if (!this.config.registryUrl) return []
    const cacheKey = `versions:${pluginId}`
    const cached = this.getFromCache<PluginVersionInfo[]>(cacheKey)
    if (cached) return cached
    const generation = this.cacheGeneration

    try {
      let payload: unknown

      if (isTauri()) {
        const { invoke } = await import("@tauri-apps/api/core")
        payload = await invoke<unknown>("plugin_marketplace_versions", {
          pluginId,
          registryUrl: this.config.registryUrl,
        })
      } else {
        const response = await proxyFetch(`${this.config.registryUrl}/plugins/${pluginId}/versions`)
        if (!response.ok) {
          throw normalizeOperationError(
            new Error(`Failed to get versions: HTTP ${response.status}`),
            "Failed to get versions",
            response.status
          )
        }
        payload = await response.json()
      }

      if (!Array.isArray(payload)) throw new Error("Invalid registry version list")
      const versions = payload
        .map(normalizeVersionInfo)
        .filter((entry) => entry.downloadUrl.length > 0)
      this.setCache(cacheKey, versions, generation)
      return versions
    } catch (error) {
      if (options.strict) throw error
      loggers.marketplace.error("Get versions failed:", error as Error)
      return []
    }
  }

  /**
   * Get featured plugins
   */
  async getFeaturedPlugins(): Promise<PluginRegistryEntry[]> {
    const result = await this.searchPlugins({ featured: true, limit: 10 })
    return result.plugins
  }

  /**
   * Get popular plugins
   */
  async getPopularPlugins(limit = 10): Promise<PluginRegistryEntry[]> {
    const result = await this.searchPlugins({ sortBy: "downloads", sortOrder: "desc", limit })
    return result.plugins
  }

  /**
   * Get recently updated plugins
   */
  async getRecentPlugins(limit = 10): Promise<PluginRegistryEntry[]> {
    const result = await this.searchPlugins({ sortBy: "updated", sortOrder: "desc", limit })
    return result.plugins
  }

  /**
   * Get plugin categories
   */
  async getCategories(): Promise<{ id: string; name: string; count: number }[]> {
    if (!this.config.registryUrl) return []
    const cacheKey = "categories"
    const cached = this.getFromCache<{ id: string; name: string; count: number }[]>(cacheKey)
    if (cached) return cached
    const generation = this.cacheGeneration

    try {
      const response = await proxyFetch(`${this.config.registryUrl}/categories`)
      if (!response.ok) throw new Error(`Failed to get categories: HTTP ${response.status}`)

      const categories = await response.json()
      const normalized = Array.isArray(categories)
        ? categories.map((item) => ({
            id: String(item?.id || ""),
            name: String(item?.name || ""),
            count: Number(item?.count || 0),
          }))
        : []
      this.setCache(cacheKey, normalized, generation)
      return normalized
    } catch (error) {
      loggers.marketplace.error("Get categories failed:", error as Error)
      return []
    }
  }

  /**
   * Resolve dependencies for a plugin
   */
  async resolveDependencies(
    pluginId: string,
    _version?: string
  ): Promise<DependencyResolutionResult> {
    try {
      const plugin = await this.getPlugin(pluginId)
      if (!plugin) {
        return {
          resolved: false,
          dependencies: [],
          conflicts: [],
          missing: [pluginId],
        }
      }

      const dependencies: PluginDependency[] = []
      const conflicts: { pluginId: string; required: string; available: string }[] = []
      const missing: string[] = []

      if (plugin.manifest.dependencies) {
        for (const [depId, depVersion] of Object.entries(plugin.manifest.dependencies)) {
          const depPlugin = await this.getPlugin(depId)
          if (!depPlugin) {
            missing.push(depId)
          } else if (!satisfiesConstraint(depPlugin.latestVersion, depVersion)) {
            conflicts.push({
              pluginId: depId,
              required: depVersion,
              available: depPlugin.latestVersion,
            })
          } else {
            dependencies.push({
              id: depId,
              version: depPlugin.latestVersion,
              optional: false,
            })
          }
        }
      }

      return {
        resolved: missing.length === 0 && conflicts.length === 0,
        dependencies,
        conflicts,
        missing,
      }
    } catch (error) {
      loggers.marketplace.error("Resolve dependencies failed:", error as Error)
      return {
        resolved: false,
        dependencies: [],
        conflicts: [],
        missing: [pluginId],
      }
    }
  }

  /**
   * Subscribe to installation progress
   */
  onInstallProgress(
    pluginId: string,
    listener: (progress: InstallationProgress) => void
  ): () => void {
    this.installListeners.set(pluginId, listener)
    return () => {
      this.installListeners.delete(pluginId)
    }
  }

  /**
   * Emit installation progress
   */
  private emitProgress(progress: InstallationProgress) {
    const listener = this.installListeners.get(progress.pluginId)
    if (listener) {
      listener(progress)
    }
  }

  /**
   * The registry this client installs from; a cogpack pins against it
   * (ADR-0209). Null when this build has none.
   */
  getRegistryUrl(): string | null {
    return this.config.registryUrl
  }

  /**
   * Install a plugin from the marketplace
   */
  async installPlugin(
    pluginId: string,
    version?: string,
    options: {
      installDependencies?: boolean
      operation?: InstallOperation
      /** Set when a cogpack import drives this install (ADR-0209). */
      viaCogpack?: CogpackProvenance
      /**
       * The archive checksum a cogpack pinned. The registry must still publish
       * the version with it; the host then verifies the archive against it.
       */
      expectedChecksum?: string
      config?: Record<string, unknown>
      /** Stops the install before its commit; a committed install is not undone. */
      signal?: AbortSignal
      /** The caller puts the plugin's data back to what this version reads (a rollback). */
      restoresData?: boolean
    } = {}
  ): Promise<PluginInstallResult> {
    const operation = options.operation || "install"
    const { registryUrl } = this.config
    if (!registryUrl) {
      return {
        success: false,
        error: "This build has no plugin registry to install from",
        errorCategory: "unsupported_env",
        retryable: false,
      }
    }
    try {
      // Emit initial progress
      this.emitProgress({
        pluginId,
        stage: "downloading",
        progress: 0,
        message: operation === "update" ? "Starting update..." : "Starting download...",
      })

      // Resolve dependencies first
      if (options.installDependencies !== false) {
        const deps = await this.resolveDependencies(pluginId, version)
        if (!deps.resolved) {
          return {
            success: false,
            error: `Dependency resolution failed: Missing: ${deps.missing.join(", ")}`,
            errorCategory: "validation",
            retryable: false,
          }
        }

        // Install dependencies first
        for (const dep of deps.dependencies) {
          const depResult = await this.installPlugin(dep.id, dep.version, {
            installDependencies: false,
            operation: "install",
            signal: options.signal,
          })
          if (!depResult.success) {
            return {
              success: false,
              error: `Failed to install dependency ${dep.id}: ${depResult.error}`,
              errorCategory: depResult.errorCategory || "install_conflict",
              retryable: depResult.retryable,
            }
          }
        }
      }

      // Get plugin info
      const plugin = await this.getPlugin(pluginId)
      if (!plugin) {
        return {
          success: false,
          error: "Plugin not found",
          errorCategory: "validation",
          retryable: false,
        }
      }

      // Get version info
      const versions = await this.getVersions(pluginId)
      const targetVersion = version ? versions.find((v) => v.version === version) : versions[0]

      if (!targetVersion) {
        return {
          success: false,
          error: version
            ? `Version ${version} not found for plugin ${pluginId}`
            : "Version not found",
          errorCategory: "validation",
          retryable: false,
        }
      }
      if (
        options.expectedChecksum &&
        targetVersion.checksum?.toLowerCase() !== options.expectedChecksum.toLowerCase()
      ) {
        return {
          success: false,
          error:
            `${pluginId}@${targetVersion.version} is published with checksum ` +
            `${targetVersion.checksum ?? "(none)"}, not the pinned ${options.expectedChecksum}`,
          errorCategory: "validation",
          retryable: false,
        }
      }

      this.emitProgress({
        pluginId,
        stage: "downloading",
        progress: 30,
        message:
          operation === "update"
            ? `Preparing update ${plugin.name} -> v${targetVersion.version}...`
            : `Downloading ${plugin.name} v${targetVersion.version}...`,
      })

      // Installation and updates are desktop-only.
      if (!isTauri()) {
        const unsupportedError = normalizeOperationError(
          new Error("Plugin installation requires the Cognia desktop app"),
          "Plugin installation requires the Cognia desktop app"
        )
        this.emitProgress({
          pluginId,
          stage: "error",
          progress: 0,
          message: unsupportedError.message,
          error: unsupportedError.message,
        })
        return {
          success: false,
          error: unsupportedError.message,
          errorCategory: unsupportedError.category,
          retryable: unsupportedError.retryable,
        }
      }

      this.emitProgress({
        pluginId,
        stage: "installing",
        progress: 55,
        message:
          operation === "update" ? `Updating ${plugin.name}...` : `Installing ${plugin.name}...`,
      })

      const { getPluginManager } = await import("../core/manager")
      // Rust verifies the archive while staging. The manager verifies the
      // installed receipt after commit and before finalizing its rollback
      // backup; a staged path has no installed plugin identity yet.
      const installed = await getPluginManager().installPluginFromRegistry(
        () => this.stagePluginUpdate(pluginId, targetVersion),
        options.config,
        { signal: options.signal, restoresData: options.restoresData }
      )
      const descriptor =
        installed.descriptor ||
        buildExtensionDescriptor({
          manifest: installed.manifest,
          source: "marketplace",
          path: installed.path,
          installRootKind: "installed",
        })

      // Registration has completed, including the Dexie row, before origin
      // tracking and before the install flow writes the user's configuration.
      await recordInstallOrigin({
        pluginId,
        version: targetVersion.version,
        origin: {
          kind: "registry",
          registryUrl,
          version: targetVersion.version,
          ...(targetVersion.checksum ? { checksum: targetVersion.checksum } : {}),
        },
        viaCogpack: options.viaCogpack,
      })

      this.emitProgress({
        pluginId,
        stage: "configuring",
        progress: 90,
        message: operation === "update" ? "Finalizing update..." : "Configuring plugin...",
      })

      this.emitProgress({
        pluginId,
        stage: "complete",
        progress: 100,
        message: operation === "update" ? "Update complete!" : "Installation complete!",
      })

      return { success: true, descriptor }
    } catch (error) {
      const normalized = normalizeOperationError(error, "Installation failed")
      this.emitProgress({
        pluginId,
        stage: "error",
        progress: 0,
        message: normalized.message,
        error: normalized.message,
      })
      return {
        success: false,
        error: normalized.message,
        errorCategory: normalized.category,
        retryable: normalized.retryable,
        ...(error instanceof PluginInstallCancelledError ? { cancelled: true as const } : {}),
      }
    }
  }

  /**
   * Download, authenticate, extract, and validate an update into host-owned
   * transaction storage. The current plugin directory is not modified.
   */
  async stagePluginUpdate(
    pluginId: string,
    version: PluginVersionInfo
  ): Promise<StagedPluginUpdate> {
    if (!isTauri()) {
      throw new Error("Plugin update staging requires the Cognia desktop app")
    }
    const { invoke } = await import("@tauri-apps/api/core")
    const { getPluginSignatureVerifier } = await import("@/lib/plugin/security/signature")
    const staged = await invoke<StagedPluginUpdate>("plugin_stage_version", {
      pluginId,
      version: version.version,
      downloadUrl: version.downloadUrl,
      checksum: version.checksum,
      signatureHex: version.signature,
      publicKeyHex: version.publicKey,
      requireSignature: getPluginSignatureVerifier().getConfig().requireSignatures,
    })
    if (
      staged.pluginId !== pluginId ||
      staged.version !== version.version ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        staged.transactionId
      )
    ) {
      throw new Error("Host returned an invalid staged update descriptor")
    }
    const validation = validatePluginManifest(staged.manifest)
    if (
      !validation.valid ||
      staged.manifest.id !== pluginId ||
      staged.manifest.version !== version.version
    ) {
      await invoke("plugin_discard_staged_update", {
        pluginId,
        transactionId: staged.transactionId,
      }).catch(() => undefined)
      throw new Error(
        `Staged plugin manifest is invalid: ${validation.errors.join(", ") || "identity or version differs from the selected package"}`
      )
    }
    return staged
  }

  async commitStagedPluginUpdate(staged: StagedPluginTransaction): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core")
    await invoke("plugin_commit_staged_update", {
      pluginId: staged.pluginId,
      transactionId: staged.transactionId,
      expectedVersion: staged.version,
    })
  }

  async discardStagedPluginUpdate(staged: StagedPluginTransaction): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core")
    await invoke("plugin_discard_staged_update", {
      pluginId: staged.pluginId,
      transactionId: staged.transactionId,
    })
  }

  async finalizeStagedPluginUpdate(staged: StagedPluginTransaction): Promise<void> {
    const { invoke } = await import("@tauri-apps/api/core")
    await invoke("plugin_finalize_staged_update", {
      pluginId: staged.pluginId,
      transactionId: staged.transactionId,
    })
  }

  /**
   * Update plugin using an optional target version.
   */
  async updatePlugin(pluginId: string, version?: string): Promise<PluginInstallResult> {
    return this.installPlugin(pluginId, version, {
      installDependencies: true,
      operation: "update",
    })
  }

  /**
   * Check for updates
   */
  async checkForUpdates(
    installedPlugins: { id: string; version: string }[]
  ): Promise<{ id: string; currentVersion: string; latestVersion: string }[]> {
    const updates: { id: string; currentVersion: string; latestVersion: string }[] = []

    for (const installed of installedPlugins) {
      const plugin = await this.getPlugin(installed.id)
      // M03: Only flag strictly newer semver versions as updates (never older
      // marketplace releases or build-metadata-equivalent versions).
      if (plugin && compareVersions(plugin.latestVersion, installed.version) > 0) {
        updates.push({
          id: installed.id,
          currentVersion: installed.version,
          latestVersion: plugin.latestVersion,
        })
      }
    }

    return updates
  }

  /**
   * Clear the cache
   */
  clearCache() {
    this.cacheGeneration += 1
    this.cache.clear()
    this.missCache.clear()
    this.inFlightSearches.clear()
  }

  /**
   * Record a failed/absent `getPlugin` lookup so repeated checks within the
   * negative-cache window short-circuit instead of re-hitting the registry.
   */
  private rememberMiss(cacheKey: string, generation: number, error?: Error): void {
    if (generation !== this.cacheGeneration) return
    if (this.missCache.size >= MAX_CACHE_SIZE) {
      const oldestKey = this.missCache.keys().next().value
      if (oldestKey) this.missCache.delete(oldestKey)
    }
    this.missCache.set(cacheKey, { expires: Date.now() + NEGATIVE_CACHE_TTL, error })
  }

  // =============================================================================
  // Private Helpers
  // =============================================================================

  private getFromCache<T>(key: string): T | null {
    const cached = this.cache.get(key)
    if (!cached) return null

    if (Date.now() - cached.timestamp > this.config.cacheTimeout) {
      this.cache.delete(key)
      return null
    }

    return cached.data as T
  }

  private setCache(key: string, data: unknown, generation: number) {
    if (generation !== this.cacheGeneration) return
    // Evict oldest entries when cache exceeds max size
    if (this.cache.size >= MAX_CACHE_SIZE) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey) this.cache.delete(oldestKey)
    }
    this.cache.set(key, { data, timestamp: Date.now() })
  }
}

// =============================================================================
// Singleton Instance
// =============================================================================

let marketplaceInstance: PluginMarketplace | null = null

/**
 * Get the marketplace instance
 */
export function getPluginMarketplace(config?: Partial<MarketplaceConfig>): PluginMarketplace {
  if (!marketplaceInstance) {
    marketplaceInstance = new PluginMarketplace(config)
  }
  return marketplaceInstance
}

/**
 * Reset the marketplace instance
 */
export function resetPluginMarketplace() {
  marketplaceInstance = null
}

// =============================================================================
// React Hook
// =============================================================================

/**
 * Hook to access the marketplace
 */
export function usePluginMarketplace(): PluginMarketplace {
  return getPluginMarketplace()
}
