/**
 * Tests for Plugin Backup Manager
 */

const mockPlugins = {
  "plugin-a": {
    manifest: { version: "1.0.0" },
    path: "/plugins/plugin-a",
  },
}

import { PluginBackupManager, getPluginBackupManager, resetPluginBackupManager } from "./backup"

// Mock Tauri invoke
jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(),
}))

jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: {
    getState: () => ({
      plugins: mockPlugins,
    }),
  },
}))

jest.mock("../core/manager", () => ({
  getPluginManager: () => {
    const runtime = {
      withPluginPackageMutation: jest.fn((_id: string, operation: () => Promise<unknown>) =>
        operation()
      ),
      getPluginLifecycleState: jest.fn(async () => ({ actual: "inactive" })),
      hasUnresolvedActivationResources: jest.fn(() => false),
    }
    return runtime
  },
}))

import { invoke } from "@tauri-apps/api/core"
const mockInvoke = invoke as jest.MockedFunction<typeof invoke>

describe("PluginBackupManager", () => {
  let manager: PluginBackupManager

  beforeEach(() => {
    resetPluginBackupManager()
    manager = new PluginBackupManager()
    mockInvoke.mockReset()
  })

  describe("Backup Creation", () => {
    it("pins the oldest selected backup when creating a sixth copy", async () => {
      for (let index = 0; index < 6; index++) {
        mockInvoke.mockResolvedValueOnce({
          backupId: "plugin-a-" + index,
          pluginId: "plugin-a",
          createdAt: new Date(1700000000000 + index).toISOString(),
          label: "manual",
          sizeBytes: 1,
          path: "/backups/" + index,
        })
        const result = await manager.createBackup(
          "plugin-a",
          index === 5 ? { preserveBackupId: "plugin-a-0" } : {}
        )
        expect(result.success).toBe(true)
      }
      expect(manager.getBackups("plugin-a")).toHaveLength(5)
      expect(manager.getBackup("plugin-a-0")).toBeDefined()
      expect(manager.getBackup("plugin-a-5")).toBeDefined()
      expect(mockInvoke).toHaveBeenCalledWith("plugin_backup_delete", {
        pluginId: "plugin-a",
        backupId: "plugin-a-1",
      })
    })

    it("B18 preserves the restore target while creating a safety backup at the retention limit", async () => {
      manager = new PluginBackupManager({ maxBackupsPerPlugin: 1 })
      const payload = (id: string) => ({
        backupId: id,
        pluginId: "plugin-a",
        createdAt: new Date().toISOString(),
        label: "manual",
        sizeBytes: 1,
        path: `/backups/${id}`,
      })
      mockInvoke.mockResolvedValueOnce(payload("plugin-a-selected"))
      await manager.createBackup("plugin-a")
      mockInvoke.mockResolvedValueOnce(payload("plugin-a-safety"))
      await manager.createBackup("plugin-a", { preserveBackupId: "plugin-a-selected" })
      expect(manager.getBackup("plugin-a-selected")).toBeDefined()
      expect(manager.getBackup("plugin-a-safety")).toBeDefined()
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_backup_delete", expect.anything())
    })
    it("should create a backup", async () => {
      mockInvoke.mockResolvedValueOnce({
        backupId: "plugin-a-backup-1",
        pluginId: "plugin-a",
        createdAt: new Date().toISOString(),
        label: "manual",
        sizeBytes: 1024,
        path: "/backups/backup-1",
      })

      const backup = await manager.createBackup("plugin-a", { reason: "manual" })

      expect(backup.backup?.pluginId).toBe("plugin-a")
      expect(backup.backup?.version).toBe("1.0.0")
      expect(backup.backup?.reason).toBe("manual")
      expect(mockInvoke).toHaveBeenCalledWith("plugin_backup_create", {
        pluginId: "plugin-a",
        label: "manual",
      })
    })

    it("should include metadata in backup", async () => {
      mockInvoke.mockResolvedValueOnce({
        backupId: "plugin-a-backup-1",
        pluginId: "plugin-a",
        createdAt: new Date().toISOString(),
        label: "pre-update",
        sizeBytes: 1024,
        path: "/backups/backup-1",
      })

      const backup = await manager.createBackup("plugin-a", {
        reason: "pre-update",
        metadata: { previousVersion: "0.9.0" },
      })

      expect(backup.backup?.metadata?.previousVersion).toBe("0.9.0")
    })
  })

  describe("Backup Listing", () => {
    it("should list backups for a plugin", () => {
      // getBackups returns from local cache, not async
      const backups = manager.getBackups("plugin-a")

      // Empty by default since no backups created
      expect(backups.length).toBe(0)
    })

    it("should get a specific backup", () => {
      // getBackup takes only backupId parameter
      const backup = manager.getBackup("backup-1")

      // Returns undefined when not found
      expect(backup).toBeUndefined()
    })

    it("should return undefined for non-existent backup", () => {
      const backup = manager.getBackup("non-existent")

      expect(backup).toBeUndefined()
    })
  })

  describe("Backup Restoration", () => {
    it("B18 reports a restart when raw restore leaves an active runtime stale", async () => {
      mockInvoke.mockResolvedValueOnce({
        backupId: "plugin-a-active-backup",
        pluginId: "plugin-a",
        createdAt: new Date().toISOString(),
        label: "manual",
        sizeBytes: 1,
        path: "/backups/active-backup",
      })
      const created = await manager.createBackup("plugin-a")
      Object.assign(mockPlugins["plugin-a"], { status: "enabled" })
      try {
        expect(await manager.restore(created.backup!.id)).toMatchObject({
          success: true,
          requiresRestart: true,
        })
      } finally {
        delete (mockPlugins["plugin-a"] as { status?: string }).status
      }
    })
    it("should restore from backup", async () => {
      // restore takes only backupId
      const result = await manager.restore("backup-1")

      // Returns error when backup not found
      expect(result.success).toBe(false)
      expect(result.error).toBe("Backup not found")
    })

    it("should restore latest backup", async () => {
      const result = await manager.restoreLatest("plugin-a")

      // Returns error when no backups found
      expect(result.success).toBe(false)
      expect(result.error).toBe("No backups found for plugin")
    })

    it("restores a host backup with the current plugin and backup identifiers", async () => {
      mockInvoke
        .mockResolvedValueOnce({
          backupId: "plugin-a-20260728T120000",
          pluginId: "plugin-a",
          createdAt: new Date().toISOString(),
          label: "pre-update",
          sizeBytes: 1024,
          path: "/backups/plugin-a-20260728T120000.tar.gz",
        })
        .mockResolvedValueOnce(undefined)

      const created = await manager.createBackup("plugin-a", { reason: "pre-update" })
      const restored = await manager.restore(created.backup!.id)

      expect(restored.success).toBe(true)
      expect(mockInvoke).toHaveBeenLastCalledWith("plugin_backup_restore", {
        pluginId: "plugin-a",
        backupId: "plugin-a-20260728T120000",
      })
    })
  })

  describe("restoring a chosen version (I10)", () => {
    const created = {
      backupId: "plugin-a-20260728T120000",
      pluginId: "plugin-a",
      createdAt: new Date().toISOString(),
      label: "pre-update",
      sizeBytes: 1024,
      path: "/backups/plugin-a-20260728T120000.tar.gz",
    }

    it("sends the version for the Host to check and reports its refusal as untouched", async () => {
      mockInvoke
        .mockResolvedValueOnce(created)
        .mockRejectedValueOnce(
          new Error(
            "invalid argument: PLUGIN_BACKUP_IDENTITY_MISMATCH: the backup holds version 0.9.0, not version 1.0.0"
          )
        )
      const { backup } = await manager.createBackup("plugin-a", { reason: "pre-update" })
      expect(await manager.restore(backup!.id, undefined, "1.0.0")).toMatchObject({
        success: false,
        refused: true,
      })
      expect(mockInvoke).toHaveBeenLastCalledWith("plugin_backup_restore", {
        pluginId: "plugin-a",
        backupId: created.backupId,
        expectedVersion: "1.0.0",
      })
    })

    it("does not claim an untouched package for any other failure", async () => {
      mockInvoke.mockResolvedValueOnce(created).mockRejectedValueOnce(new Error("disk full"))
      const { backup } = await manager.createBackup("plugin-a", { reason: "pre-update" })
      expect(await manager.restore(backup!.id, undefined, "1.0.0")).not.toHaveProperty("refused")
    })
  })

  describe("durable update recovery", () => {
    const key = "plugin:backup:index:~/.cognia/backups/plugins"
    let previous: PropertyDescriptor | undefined
    let cells: Map<string, string>
    const pendingBackup = () => ({
      id: "plugin-a-before-update",
      pluginId: "plugin-a",
      version: "1.0.0",
      createdAt: new Date(),
      reason: "pre-update",
      size: 1,
      path: "/backup",
      metadata: {
        transactionId: "update-txn",
        targetVersion: "2.0.0",
        hostStateRestorePending: true,
      },
    })

    beforeEach(() => {
      cells = new Map()
      previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
          getItem: (name: string) => cells.get(name) ?? null,
          setItem: (name: string, value: string) => void cells.set(name, value),
        },
      })
    })

    afterEach(() => {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous)
      else delete (globalThis as { localStorage?: unknown }).localStorage
    })

    it("arms a persisted obligation before mutation and discovers it in a fresh manager", async () => {
      const backup = pendingBackup()
      backup.metadata.hostStateRestorePending = false
      cells.set(key, JSON.stringify({ "plugin-a": [backup] }))
      await manager.initialize()
      manager.beginUpdateRecovery(backup.id)
      expect(manager.getPendingUpdateRestore("plugin-a")).toBeUndefined()
      manager.endUpdateRecoveryAttempt(backup.id)
      expect(new PluginBackupManager().getPendingUpdateRestore("plugin-a")).toMatchObject({
        id: backup.id,
      })
    })

    it("retains the obligation after journal discard and a failed host-state restore", async () => {
      const backup = pendingBackup()
      cells.set(key, JSON.stringify({ "plugin-a": [backup] }))
      mockInvoke.mockImplementation(async (command) => {
        if (command === "plugin_backup_restore") throw new Error("restore interrupted")
        return undefined
      })
      expect(await manager.restore(backup.id)).toMatchObject({ success: false })
      expect(mockInvoke.mock.calls.map(([command]) => command)).toEqual([
        "plugin_discard_staged_update",
        "plugin_backup_restore",
      ])
      expect(new PluginBackupManager().getPendingUpdateRestore("plugin-a")).toMatchObject({
        id: backup.id,
      })
      mockInvoke.mockResolvedValue(undefined)
      expect(await new PluginBackupManager().restore(backup.id)).toMatchObject({ success: true })
      expect(new PluginBackupManager().getPendingUpdateRestore("plugin-a")).toBeUndefined()
    })

    it("preserves the obligation at the discard-to-restore interruption point", async () => {
      const backup = pendingBackup()
      cells.set(key, JSON.stringify({ "plugin-a": [backup] }))
      let release!: () => void
      let started!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const entered = new Promise<void>((resolve) => {
        started = resolve
      })
      mockInvoke.mockImplementation(async (command) => {
        if (command === "plugin_backup_restore") {
          started()
          await gate
        }
      })
      const restore = manager.restore(backup.id)
      await entered
      expect(new PluginBackupManager().getPendingUpdateRestore("plugin-a")).toMatchObject({
        id: backup.id,
      })
      release()
      expect(await restore).toMatchObject({ success: true })
    })

    it("refuses direct pending recovery over unresolved runtime resources", async () => {
      const backup = pendingBackup()
      cells.set(key, JSON.stringify({ "plugin-a": [backup] }))
      const { getPluginManager } = await import("../core/manager")
      const runtime = getPluginManager()
      jest.spyOn(runtime, "hasUnresolvedActivationResources").mockReturnValue(true)
      expect(await manager.restore(backup.id, runtime)).toMatchObject({
        success: false,
        error: expect.stringContaining("cleanup first"),
      })
      expect(mockInvoke).not.toHaveBeenCalled()
      expect(manager.getPendingUpdateRestore("plugin-a")).toBeDefined()
    })

    it("retains the obligation if journal recovery fails before restoring host state", async () => {
      const backup = pendingBackup()
      cells.set(key, JSON.stringify({ "plugin-a": [backup] }))
      mockInvoke.mockRejectedValueOnce(new Error("journal recovery failed"))
      expect(await manager.restore(backup.id)).toMatchObject({ success: false })
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_backup_restore", expect.anything())
      expect(new PluginBackupManager().getPendingUpdateRestore("plugin-a")).toBeDefined()
    })

    it("retains a retry record if clearing it fails after restoring package and host state", async () => {
      const backup = pendingBackup()
      cells.set(key, JSON.stringify({ "plugin-a": [backup] }))
      let restored = false
      mockInvoke.mockImplementation(async (command) => {
        if (command === "plugin_backup_restore") restored = true
      })
      localStorage.setItem = () => {
        throw new Error("cannot clear recovery record")
      }
      expect(await manager.restore(backup.id)).toMatchObject({
        success: false,
        error: "cannot clear recovery record",
      })
      expect(restored).toBe(true)
      expect(new PluginBackupManager().getPendingUpdateRestore("plugin-a")).toBeDefined()
    })

    it("fails closed when the recovery obligation cannot be persisted", async () => {
      const backup = pendingBackup()
      backup.metadata.hostStateRestorePending = false
      cells.set(key, JSON.stringify({ "plugin-a": [backup] }))
      await manager.initialize()
      localStorage.setItem = () => {
        throw new Error("storage full")
      }
      expect(() => manager.beginUpdateRecovery(backup.id)).toThrow("storage full")
    })

    it("does not delete or prune a backup that still owes host-state restoration", async () => {
      const backup = pendingBackup()
      cells.set(key, JSON.stringify({ "plugin-a": [backup] }))
      await manager.initialize()
      expect(await manager.deleteBackup(backup.id)).toBe(false)
      expect(await manager.cleanupOldBackups("plugin-a", 0)).toBe(0)
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_backup_delete", expect.anything())
      expect(new PluginBackupManager().getPendingUpdateRestore("plugin-a")).toMatchObject({
        id: backup.id,
      })
    })
  })

  describe("Backup Deletion", () => {
    it("should delete a backup", async () => {
      // deleteBackup takes only backupId
      const result = await manager.deleteBackup("backup-1")

      // Returns false when backup not found
      expect(result).toBe(false)
    })

    it("deletes a host backup with a confined plugin-scoped identifier", async () => {
      mockInvoke
        .mockResolvedValueOnce({
          backupId: "plugin-a-20260728T120000",
          pluginId: "plugin-a",
          createdAt: new Date().toISOString(),
          label: "manual",
          sizeBytes: 1024,
          path: "/backups/plugin-a-20260728T120000.tar.gz",
        })
        .mockResolvedValueOnce(undefined)
      const created = await manager.createBackup("plugin-a")

      await expect(manager.deleteBackup(created.backup!.id)).resolves.toBe(true)
      expect(mockInvoke).toHaveBeenLastCalledWith("plugin_backup_delete", {
        pluginId: "plugin-a",
        backupId: "plugin-a-20260728T120000",
      })
    })

    it("should delete all backups for a plugin", async () => {
      const deleted = await manager.deleteAllBackups("plugin-a")

      // Returns 0 when no backups found
      expect(deleted).toBe(0)
    })
  })

  describe("Auto Backup", () => {
    it("should check if auto backup is enabled", () => {
      // Default state is false per BackupConfig
      expect(manager.isAutoBackupEnabled()).toBe(false)
    })

    it("should toggle auto backup", () => {
      manager.setAutoBackupEnabled(true)
      expect(manager.isAutoBackupEnabled()).toBe(true)

      manager.setAutoBackupEnabled(false)
      expect(manager.isAutoBackupEnabled()).toBe(false)
    })
  })

  describe("Backup Size", () => {
    it("should get total backup size for a plugin", () => {
      // getTotalBackupSize returns from local cache (synchronous)
      const size = manager.getTotalBackupSize("plugin-a")

      // Returns 0 when no backups exist
      expect(size).toBe(0)
    })

    it("should get total backup size for all plugins", () => {
      const size = manager.getTotalBackupSize()

      // Returns 0 when no backups exist
      expect(size).toBe(0)
    })
  })

  describe("Cleanup", () => {
    it("should cleanup old backups", async () => {
      // cleanupOldBackups returns count of deleted backups
      const deleted = await manager.cleanupOldBackups("plugin-a", 3)

      // Returns 0 when no backups to cleanup
      expect(deleted).toBe(0)
    })

    // Regression guard. `plugin_backup_delete` takes (pluginId, backupId) and
    // reads no `path`; this loop used to send `{ path }`, so every prune
    // rejected on two missing arguments and `recordSilentFailure` swallowed the
    // rejection -- retention silently never pruned and backups grew without
    // bound. Asserting the ARGUMENT SHAPE is the point: a call-count assertion
    // passed happily while the call was unusable.
    it("prunes by the (pluginId, backupId) pair the host actually takes", async () => {
      // This suite runs in the node environment, where `localStorage` is
      // undefined and the backup index therefore loads empty. Stub it so the
      // prune loop has something to prune.
      const cells = new Map<string, string>()
      const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
          getItem: (key: string) => cells.get(key) ?? null,
          setItem: (key: string, value: string) => void cells.set(key, value),
          removeItem: (key: string) => void cells.delete(key),
        },
      })

      try {
        cells.set(
          "plugin:backup:index:~/.cognia/backups/plugins",
          JSON.stringify({
            "plugin-a": [1, 2, 3].map((n) => ({
              id: `backup-${n}`,
              pluginId: "plugin-a",
              version: "1.0.0",
              createdAt: new Date(Date.UTC(2026, 0, n)).toISOString(),
              reason: "manual",
              size: 10,
              path: `/backups/backup-${n}`,
            })),
          })
        )

        const seeded = new PluginBackupManager({ autoBackupEnabled: false })
        await seeded.initialize()
        mockInvoke.mockResolvedValue(undefined)

        const deleted = await seeded.cleanupOldBackups("plugin-a", 1)

        expect(deleted).toBe(2)
        const deleteCalls = mockInvoke.mock.calls.filter(
          ([command]) => command === "plugin_backup_delete"
        )
        // Newest-first: the loop pops off the tail.
        expect(deleteCalls.map(([, args]) => args)).toEqual([
          { pluginId: "plugin-a", backupId: "backup-3" },
          { pluginId: "plugin-a", backupId: "backup-2" },
        ])
      } finally {
        if (previous) {
          Object.defineProperty(globalThis, "localStorage", previous)
        } else {
          delete (globalThis as { localStorage?: unknown }).localStorage
        }
      }
    })
  })
})

describe("Singleton", () => {
  it("should return the same instance", () => {
    resetPluginBackupManager()
    const instance1 = getPluginBackupManager()
    const instance2 = getPluginBackupManager()
    expect(instance1).toBe(instance2)
  })
})
