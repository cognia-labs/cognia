/**
 * Plugin Backup System
 *
 * Handles plugin state backup, restore, and migration.
 */

import { invoke } from "@tauri-apps/api/core"
import { loggers } from "../core/logger"
import { recordSilentFailure } from "../contracts/diagnostics-store"
import { canUseTauriInvoke } from "@/lib/native/utils"
import { usePluginStore } from "@/stores/plugin-runtime"
import type { PluginManager } from "../core/manager"

// =============================================================================
// Types
// =============================================================================

export interface PluginBackup {
  id: string
  pluginId: string
  version: string
  createdAt: Date
  reason: BackupReason
  size: number
  path: string
  metadata?: Record<string, unknown>
}

export type BackupReason =
  "manual" | "pre-update" | "pre-uninstall" | "scheduled" | "migration" | "auto"

export interface BackupConfig {
  maxBackupsPerPlugin: number
  autoBackupEnabled: boolean
  autoBackupIntervalMs: number
  includeConfig: boolean
  includeData: boolean
  compressBackups: boolean
  backupPath: string
}

export interface BackupResult {
  success: boolean
  backup?: PluginBackup
  error?: string
  duration: number
}

export interface RestoreResult {
  success: boolean
  pluginId: string
  restoredVersion: string
  error?: string
  duration: number
  requiresRestart: boolean
  /** The archive was not what was asked for; the installed package was not touched. */
  refused?: true
}

/** The Host's refusal of an archive that holds another version (`backup.rs`). */
const BACKUP_IDENTITY_MISMATCH = "PLUGIN_BACKUP_IDENTITY_MISMATCH"

export interface BackupContents {
  manifest: Record<string, unknown>
  config: Record<string, unknown>
  data?: Record<string, unknown>
  files: string[]
}

interface HostBackupPayload {
  backupId: string
  pluginId: string
  label?: string | null
  createdAt: string
  sizeBytes: number
  path: string
}

// =============================================================================
// Plugin Backup Manager
// =============================================================================

export class PluginBackupManager {
  private config: BackupConfig
  private backups: Map<string, PluginBackup[]> = new Map()
  private autoBackupInterval: ReturnType<typeof setInterval> | null = null
  private activeUpdateRecoveries = new Set<string>()

  constructor(config: Partial<BackupConfig> = {}) {
    this.config = {
      maxBackupsPerPlugin: 5,
      autoBackupEnabled: false,
      autoBackupIntervalMs: 86400000, // 24 hours
      includeConfig: true,
      includeData: true,
      compressBackups: true,
      backupPath: "~/.cognia/backups/plugins",
      ...config,
    }
  }

  private getIndexStorageKey(): string {
    return `plugin:backup:index:${this.config.backupPath}`
  }

  private readIndexFromStorage(): Record<string, PluginBackup[]> | null {
    try {
      if (typeof localStorage === "undefined") {
        return null
      }
      const raw = localStorage.getItem(this.getIndexStorageKey())
      return raw ? (JSON.parse(raw) as Record<string, PluginBackup[]>) : null
    } catch {
      return null
    }
  }

  private writeIndexToStorage(index: Record<string, PluginBackup[]>, required = false): void {
    try {
      if (typeof localStorage === "undefined") {
        if (required) throw new Error("Plugin update recovery storage is unavailable")
        return
      }
      localStorage.setItem(this.getIndexStorageKey(), JSON.stringify(index))
    } catch (error) {
      if (required) throw error
      recordSilentFailure(
        "<backup-index>",
        {
          site: "backup.writeIndexToStorage",
          message: "Plugin backup index persistence skipped (storage unavailable).",
          expected: false,
        },
        error
      )
    }
  }

  /** Persist before package commit; only this live update may suppress recovery UI. */
  beginUpdateRecovery(backupId: string): void {
    const backup = this.getBackup(backupId)
    if (!backup || typeof backup.metadata?.transactionId !== "string") {
      throw new Error("Update backup has no transaction identity")
    }
    const pending = this.getPendingUpdateRestore(backup.pluginId, true)
    if (pending && pending.id !== backupId)
      throw new Error(`Pending restore from backup ${pending.id}`)
    this.writeUpdateRecoveryMarker(backup, true)
    this.activeUpdateRecoveries.add(backupId)
  }

  endUpdateRecoveryAttempt(backupId: string): void {
    this.activeUpdateRecoveries.delete(backupId)
  }

  completeUpdateRecovery(backupId: string): void {
    const backup = this.getBackup(backupId)
    if (!backup) throw new Error(`Update backup ${backupId} is unavailable`)
    this.writeUpdateRecoveryMarker(backup, false)
    this.activeUpdateRecoveries.delete(backupId)
  }

  getPendingUpdateRestore(pluginId: string, includeActive = false): PluginBackup | undefined {
    return this.getBackups(pluginId).find(
      (backup) =>
        backup.metadata?.hostStateRestorePending === true &&
        (includeActive || !this.activeUpdateRecoveries.has(backup.id))
    )
  }

  private writeUpdateRecoveryMarker(backup: PluginBackup, pending: boolean): void {
    const index = this.readIndexFromStorage() ?? Object.fromEntries(this.backups)
    const updated = {
      ...backup,
      metadata: { ...backup.metadata, hostStateRestorePending: pending },
    }
    const backups = index[backup.pluginId] ?? this.backups.get(backup.pluginId) ?? []
    index[backup.pluginId] = [updated, ...backups.filter((item) => item.id !== backup.id)]
    // A best-effort write is insufficient here: without it package mutation
    // would leave no durable owner for a later host-state restore.
    this.writeIndexToStorage(index, true)
    this.backups.set(
      backup.pluginId,
      index[backup.pluginId].map((item) => ({ ...item, createdAt: new Date(item.createdAt) }))
    )
  }

  private getPluginRuntime(pluginId: string) {
    return usePluginStore.getState().plugins[pluginId]
  }

  private async calculatePathSize(path: string): Promise<number> {
    try {
      const { stat, readDir } = await import("@tauri-apps/plugin-fs")

      const walk = async (target: string): Promise<number> => {
        const info = await stat(target)
        if (!info.isDirectory) {
          return info.size
        }

        let total = 0
        const entries = await readDir(target)
        for (const entry of entries) {
          if (!entry.name) continue
          total += await walk(`${target}/${entry.name}`)
        }
        return total
      }

      return await walk(path)
    } catch {
      return 0
    }
  }

  private async inspectBackup(backupPath: string): Promise<BackupContents | null> {
    try {
      const { stat, readDir, readTextFile } = await import("@tauri-apps/plugin-fs")
      const files: string[] = []

      const walk = async (target: string): Promise<void> => {
        const info = await stat(target)
        if (!info.isDirectory) {
          files.push(target)
          return
        }
        const entries = await readDir(target)
        for (const entry of entries) {
          if (!entry.name) continue
          await walk(`${target}/${entry.name}`)
        }
      }

      await walk(backupPath)

      let manifest: Record<string, unknown> = {}
      const manifestPath = `${backupPath}/plugin.json`
      try {
        const raw = await readTextFile(manifestPath)
        manifest = JSON.parse(raw) as Record<string, unknown>
      } catch (error) {
        recordSilentFailure(
          "<backup-inspect>",
          {
            site: "backup.inspectBackup.readManifest",
            message: "Backup directory has no readable plugin.json (older backups are normal).",
            expected: true,
          },
          error
        )
      }

      return {
        manifest,
        config: {},
        data: {},
        files,
      }
    } catch {
      return null
    }
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================

  async initialize(): Promise<void> {
    await this.loadBackupIndex()

    if (this.config.autoBackupEnabled) {
      this.startAutoBackup()
    }
  }

  private async loadBackupIndex(): Promise<void> {
    try {
      const index = this.readIndexFromStorage() ?? {}

      for (const [pluginId, backups] of Object.entries(index)) {
        this.backups.set(
          pluginId,
          backups.map((b) => ({
            ...b,
            createdAt: new Date(b.createdAt),
          }))
        )
      }
    } catch (error) {
      loggers.manager.warn("[Backup] Failed to load backup index:", error)
    }
  }

  // ===========================================================================
  // Backup Creation
  // ===========================================================================

  async createBackup(
    pluginId: string,
    options: {
      reason?: BackupReason
      metadata?: Record<string, unknown>
      /** Keep the restore target and this safety snapshot through restoration. */
      preserveBackupId?: string
    } = {}
  ): Promise<BackupResult> {
    const startTime = Date.now()

    try {
      const pluginRuntime = this.getPluginRuntime(pluginId)
      const version = pluginRuntime?.manifest.version || "unknown"
      const sourcePath = pluginRuntime?.path
      if (!sourcePath) {
        throw new Error(`Plugin path not found for ${pluginId}`)
      }

      // The host snapshots both the immutable package and its host-owned state.
      // Only stable identifiers cross this boundary; callers never choose a
      // filesystem destination.
      const payload = await invoke<HostBackupPayload>("plugin_backup_create", {
        pluginId,
        label: options.reason || "manual",
      })
      if (payload.pluginId !== pluginId || !payload.backupId.startsWith(`${pluginId}-`)) {
        throw new Error("Host returned an invalid plugin backup descriptor")
      }

      const backup: PluginBackup = {
        id: payload.backupId,
        pluginId,
        version,
        createdAt: new Date(payload.createdAt),
        reason: options.reason || "manual",
        size: payload.sizeBytes,
        path: payload.path,
        metadata: options.metadata,
      }

      this.addBackupToIndex(backup)

      // Cleanup old backups
      await this.cleanupOldBackups(
        pluginId,
        undefined,
        options.preserveBackupId ? [options.preserveBackupId, backup.id] : []
      )

      return {
        success: true,
        backup,
        duration: Date.now() - startTime,
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        duration: Date.now() - startTime,
      }
    }
  }

  async createBulkBackup(
    pluginIds: string[],
    reason: BackupReason = "manual"
  ): Promise<Map<string, BackupResult>> {
    const results = new Map<string, BackupResult>()

    for (const pluginId of pluginIds) {
      const result = await this.createBackup(pluginId, { reason })
      results.set(pluginId, result)
    }

    return results
  }

  private addBackupToIndex(backup: PluginBackup): void {
    const pluginBackups = this.backups.get(backup.pluginId) || []
    pluginBackups.push(backup)
    pluginBackups.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    this.backups.set(backup.pluginId, pluginBackups)

    // Persist index
    this.saveBackupIndex()
  }

  private async saveBackupIndex(): Promise<void> {
    try {
      const index: Record<string, PluginBackup[]> = {}
      for (const [pluginId, backups] of this.backups.entries()) {
        index[pluginId] = backups
      }

      this.writeIndexToStorage(index)
    } catch (error) {
      loggers.manager.error("[Backup] Failed to save index:", error)
    }
  }

  // ===========================================================================
  // Backup Restoration
  // ===========================================================================

  /**
   * Queue owners pass their stopped runtime to avoid re-entering its lifecycle
   * queue. Direct pending-recovery callers acquire that package fence here.
   * `expectedVersion` is the version the user chose to go back to; the Host
   * refuses an archive that holds another one before it replaces anything.
   * `keepPending` leaves an interrupted update's recovery owed: the caller has
   * more to restore, and ends it with {@link completeUpdateRecovery}.
   */
  async restore(
    backupId: string,
    stoppedRuntime?: PluginManager,
    expectedVersion?: string,
    options: { keepPending?: boolean } = {}
  ): Promise<RestoreResult> {
    const startTime = Date.now()

    // Find backup
    const backup = this.getBackup(backupId)

    if (!backup) {
      return {
        success: false,
        pluginId: "",
        restoredVersion: "",
        error: "Backup not found",
        duration: 0,
        requiresRestart: false,
      }
    }

    // Raw restores cannot refresh an already-running module. Lifecycle callers
    // pass a stopped runtime and take responsibility for scanning and reload.
    let requiresRestart = [
      "loading",
      "loaded",
      "enabling",
      "enabled",
      "disabling",
      "suspended",
    ].includes(this.getPluginRuntime(backup.pluginId)?.status ?? "")
    try {
      if (backup.metadata?.hostStateRestorePending === true && !stoppedRuntime) {
        const { getPluginManager } = await import("../core/manager")
        const manager = getPluginManager()
        return await manager.withPluginPackageMutation(backup.pluginId, () =>
          this.restore(backupId, manager, expectedVersion, options)
        )
      }
      if (stoppedRuntime) {
        const lifecycle = await stoppedRuntime.getPluginLifecycleState(backup.pluginId, {
          ignorePendingUpdateRestore: true,
        })
        if (
          stoppedRuntime.hasUnresolvedActivationResources(backup.pluginId) ||
          ["active", "activating", "stopping", "dirty"].includes(lifecycle.actual) ||
          ["loading", "loaded", "enabling", "enabled", "disabling", "suspended"].includes(
            this.getPluginRuntime(backup.pluginId)?.status ?? ""
          )
        ) {
          requiresRestart = true
          throw new Error(
            `Pending restore from backup ${backupId}; stop the plugin and complete runtime cleanup first`
          )
        }
      }
      // Restore via Tauri
      if (!this.getPluginRuntime(backup.pluginId)?.path) {
        throw new Error(`Plugin path not found for ${backup.pluginId}`)
      }
      if (backup.metadata?.hostStateRestorePending === true) {
        // The update journal owns the promoted package. Recover it before the
        // backup replaces package + host state; keep the metadata obligation
        // through both native operations and any interruption between them.
        await invoke("plugin_discard_staged_update", {
          pluginId: backup.pluginId,
          transactionId: backup.metadata.transactionId,
        })
      }
      await invoke("plugin_backup_restore", {
        pluginId: backup.pluginId,
        backupId: backup.id,
        ...(expectedVersion === undefined ? {} : { expectedVersion }),
      })
      if (backup.metadata?.hostStateRestorePending === true && !options.keepPending) {
        this.completeUpdateRecovery(backup.id)
      }

      return {
        success: true,
        pluginId: backup.pluginId,
        restoredVersion: backup.version,
        duration: Date.now() - startTime,
        requiresRestart,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Discarding a pending update first already moved the package.
      const refused =
        message.includes(BACKUP_IDENTITY_MISMATCH) &&
        backup.metadata?.hostStateRestorePending !== true
      return {
        success: false,
        pluginId: backup.pluginId,
        restoredVersion: backup.version,
        error: message,
        duration: Date.now() - startTime,
        requiresRestart,
        ...(refused ? { refused: true as const } : {}),
      }
    }
  }

  async restoreLatest(pluginId: string): Promise<RestoreResult> {
    const backups = this.backups.get(pluginId)
    if (!backups || backups.length === 0) {
      return {
        success: false,
        pluginId,
        restoredVersion: "",
        error: "No backups found for plugin",
        duration: 0,
        requiresRestart: false,
      }
    }

    return this.restore(backups[0].id)
  }

  async restoreToVersion(
    pluginId: string,
    version: string,
    stoppedRuntime?: PluginManager
  ): Promise<RestoreResult> {
    const backups = this.getBackups(pluginId)
    const backup =
      backups.find((b) => b.version === version && b.metadata?.hostStateRestorePending === true) ??
      backups.find((b) => b.version === version)

    if (!backup) {
      return {
        success: false,
        pluginId,
        restoredVersion: "",
        error: `No backup found for version ${version}`,
        duration: 0,
        requiresRestart: false,
      }
    }

    return this.restore(backup.id, stoppedRuntime)
  }

  // ===========================================================================
  // Backup Inspection
  // ===========================================================================

  async getBackupContents(backupId: string): Promise<BackupContents | null> {
    let backup: PluginBackup | undefined
    for (const backups of this.backups.values()) {
      backup = backups.find((b) => b.id === backupId)
      if (backup) break
    }

    if (!backup) return null

    return this.inspectBackup(backup.path)
  }

  // ===========================================================================
  // Backup Deletion
  // ===========================================================================

  async deleteBackup(backupId: string, opts?: { skipSaveIndex?: boolean }): Promise<boolean> {
    for (const [pluginId, backups] of this.backups.entries()) {
      const index = backups.findIndex((b) => b.id === backupId)
      if (index !== -1) {
        const backup = backups[index]
        if (this.getBackup(backup.id)?.metadata?.hostStateRestorePending === true) return false

        try {
          await invoke("plugin_backup_delete", {
            pluginId,
            backupId: backup.id,
          })
          backups.splice(index, 1)
          this.backups.set(pluginId, backups)
          if (!opts?.skipSaveIndex) {
            await this.saveBackupIndex()
          }
          return true
        } catch (error) {
          loggers.manager.error("[Backup] Failed to delete backup:", error)
          return false
        }
      }
    }

    return false
  }

  async deleteAllBackups(pluginId: string): Promise<number> {
    const backups = this.backups.get(pluginId)
    if (!backups) return 0

    let deleted = 0
    for (const backup of [...backups]) {
      if (await this.deleteBackup(backup.id, { skipSaveIndex: true })) {
        deleted++
      }
    }
    if (deleted > 0) {
      await this.saveBackupIndex()
    }

    return deleted
  }

  async cleanupOldBackups(
    pluginId: string,
    keepCount?: number,
    preservedIds: string[] = []
  ): Promise<number> {
    const backups = this.backups.get(pluginId)
    if (!backups) return 0

    const maxToKeep = keepCount ?? this.config.maxBackupsPerPlugin
    let deleted = 0

    while (backups.length > maxToKeep) {
      const index = backups.findLastIndex(
        (backup) =>
          !preservedIds.includes(backup.id) &&
          this.getBackup(backup.id)?.metadata?.hostStateRestorePending !== true
      )
      if (index === -1) break
      const [oldest] = backups.splice(index, 1)
      if (oldest) {
        try {
          // The host deletes a backup by identity, never by path:
          // `plugin_backup_delete(plugin_id, backup_id)` declares both as
          // required and reads no `path` at all. Sending `{ path }` therefore
          // failed on BOTH missing arguments, and the `recordSilentFailure`
          // below swallowed the rejection -- so retention never pruned and a
          // plugin's backups grew past `maxBackupsPerPlugin` forever.
          // `deleteBackup` above has always called it with the right pair.
          await invoke("plugin_backup_delete", { pluginId, backupId: oldest.id })
          deleted++
        } catch (error) {
          recordSilentFailure(
            pluginId,
            {
              site: "backup.cleanupOldBackups.delete",
              message: `Failed to delete old backup at ${oldest.path}.`,
              expected: !canUseTauriInvoke(),
            },
            error
          )
        }
      }
    }

    await this.saveBackupIndex()
    return deleted
  }

  // ===========================================================================
  // Auto Backup
  // ===========================================================================

  startAutoBackup(): void {
    if (this.autoBackupInterval) {
      clearInterval(this.autoBackupInterval)
    }

    this.autoBackupInterval = setInterval(() => {
      this.runAutoBackup()
    }, this.config.autoBackupIntervalMs)
  }

  stopAutoBackup(): void {
    if (this.autoBackupInterval) {
      clearInterval(this.autoBackupInterval)
      this.autoBackupInterval = null
    }
  }

  private async runAutoBackup(): Promise<void> {
    try {
      const installedPlugins = usePluginStore
        .getState()
        .getEnabledPlugins()
        .map((plugin) => plugin.manifest.id)

      for (const pluginId of installedPlugins) {
        const lastBackup = this.backups.get(pluginId)?.[0]
        const timeSinceLastBackup = lastBackup
          ? Date.now() - lastBackup.createdAt.getTime()
          : Infinity

        if (timeSinceLastBackup >= this.config.autoBackupIntervalMs) {
          await this.createBackup(pluginId, { reason: "auto" })
        }
      }
    } catch (error) {
      loggers.manager.error("[Backup] Auto backup failed:", error)
    }
  }

  // ===========================================================================
  // Queries
  // ===========================================================================

  getBackups(pluginId: string): PluginBackup[] {
    const persisted = this.readIndexFromStorage()?.[pluginId]
    return persisted
      ? persisted.map((backup) => ({ ...backup, createdAt: new Date(backup.createdAt) }))
      : this.backups.get(pluginId) || []
  }

  getBackup(backupId: string): PluginBackup | undefined {
    const persisted = Object.values(this.readIndexFromStorage() ?? {})
      .flat()
      .find((backup) => backup.id === backupId)
    if (persisted) return { ...persisted, createdAt: new Date(persisted.createdAt) }
    for (const backups of this.backups.values()) {
      const backup = backups.find((b) => b.id === backupId)
      if (backup) return backup
    }
    return undefined
  }

  getAllBackups(): PluginBackup[] {
    const all: PluginBackup[] = []
    for (const backups of this.backups.values()) {
      all.push(...backups)
    }
    return all.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  }

  getBackupsByReason(reason: BackupReason): PluginBackup[] {
    return this.getAllBackups().filter((b) => b.reason === reason)
  }

  getTotalBackupSize(pluginId?: string): number {
    let total = 0
    if (pluginId) {
      const backups = this.backups.get(pluginId) || []
      for (const backup of backups) {
        total += backup.size
      }
    } else {
      for (const backups of this.backups.values()) {
        for (const backup of backups) {
          total += backup.size
        }
      }
    }
    return total
  }

  isAutoBackupEnabled(): boolean {
    return this.config.autoBackupEnabled
  }

  setAutoBackupEnabled(enabled: boolean): void {
    this.config.autoBackupEnabled = enabled
    if (enabled) {
      this.startAutoBackup()
    } else {
      this.stopAutoBackup()
    }
  }

  // ===========================================================================
  // Utilities
  // ===========================================================================

  private generateBackupId(): string {
    return `backup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  }

  // ===========================================================================
  // Cleanup
  // ===========================================================================

  dispose(): void {
    this.stopAutoBackup()
  }
}

// =============================================================================
// Singleton Instance
// =============================================================================

let backupManagerInstance: PluginBackupManager | null = null

export function getPluginBackupManager(config?: Partial<BackupConfig>): PluginBackupManager {
  if (!backupManagerInstance) {
    backupManagerInstance = new PluginBackupManager(config)
  }
  return backupManagerInstance
}

export function resetPluginBackupManager(): void {
  if (backupManagerInstance) {
    backupManagerInstance.dispose()
    backupManagerInstance = null
  }
}
