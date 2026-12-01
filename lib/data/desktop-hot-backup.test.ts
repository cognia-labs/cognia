import {
  createDesktopHotBackup,
  defaultDesktopHotBackupFileName,
  pickDesktopHotBackupArchiveFile,
  pickDesktopHotBackupRestoreDir,
  pickDesktopHotBackupSavePath,
  restoreDesktopHotBackup,
  verifyDesktopDataDirectory,
} from "./desktop-hot-backup"

let mockIsTauri = true
jest.mock("@/lib/platform/detect", () => ({
  isTauri: () => mockIsTauri,
}))

const mockInvoke = jest.fn()
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

const mockSave = jest.fn()
const mockOpen = jest.fn()
jest.mock("@tauri-apps/plugin-dialog", () => ({
  save: (...args: unknown[]) => mockSave(...args),
  open: (...args: unknown[]) => mockOpen(...args),
}))

describe("desktop-hot-backup IPC helpers", () => {
  beforeEach(() => {
    mockIsTauri = true
    mockInvoke.mockReset()
    mockSave.mockReset()
    mockOpen.mockReset()
  })

  it("formats a stable .cgdh default file name", () => {
    const name = defaultDesktopHotBackupFileName(new Date("2026-11-29T04:15:30.123Z"))
    expect(name).toBe("cognia-desktop-hot-backup-2026-11-29T04-15-30.cgdh")
  })

  it("rejects passphrases shorter than 8 characters before invoking native code", async () => {
    await expect(createDesktopHotBackup("/tmp/out.cgdh", "short")).rejects.toThrow(/at least 8/)
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("invokes native desktop_hot_backup_create, restore, and verify commands", async () => {
    mockInvoke.mockResolvedValueOnce({
      backupId: "desktop-1",
      archivePath: "/tmp/out.cgdh",
      manifestSha256: "abc",
      sizeBytes: 1024,
      fileCount: 5,
      databaseCount: 4,
      verified: true,
      createdAt: "2026-11-29T04:00:00Z",
    })
    const created = await createDesktopHotBackup("/tmp/out.cgdh", "long-passphrase")
    expect(created.databaseCount).toBe(4)
    expect(mockInvoke).toHaveBeenCalledWith("desktop_hot_backup_create", {
      destinationFile: "/tmp/out.cgdh",
      passphrase: "long-passphrase",
    })

    mockInvoke.mockResolvedValueOnce({
      recoveryPointId: "desktop-1",
      destination: "/tmp/restored",
      manifestSha256: "abc",
      fileCount: 5,
      readOnlySmoke: true,
    })
    const restored = await restoreDesktopHotBackup(
      "/tmp/out.cgdh",
      "/tmp/restored",
      "long-passphrase"
    )
    expect(restored.fileCount).toBe(5)
    expect(mockInvoke).toHaveBeenCalledWith("desktop_hot_backup_restore", {
      archiveFile: "/tmp/out.cgdh",
      destinationDir: "/tmp/restored",
      passphrase: "long-passphrase",
      readOnlySmoke: true,
    })

    mockInvoke.mockResolvedValueOnce({
      dataDirectory: "/data",
      fileCount: 12,
      sqliteIntegrity: true,
      checks: ["Desktop store layout"],
    })
    const verified = await verifyDesktopDataDirectory()
    expect(verified.sqliteIntegrity).toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith("desktop_hot_backup_verify", {
      dataDirectory: null,
    })
  })

  it("picks save path, archive file, and restore folder on desktop and returns null on web", async () => {
    mockSave.mockResolvedValueOnce("/tmp/machine.cgdh")
    expect(await pickDesktopHotBackupSavePath()).toBe("/tmp/machine.cgdh")

    mockOpen.mockResolvedValueOnce("/tmp/machine.cgdh")
    expect(await pickDesktopHotBackupArchiveFile()).toBe("/tmp/machine.cgdh")

    mockOpen.mockResolvedValueOnce("/tmp/restored")
    expect(await pickDesktopHotBackupRestoreDir()).toBe("/tmp/restored")

    mockIsTauri = false
    expect(await pickDesktopHotBackupSavePath()).toBeNull()
    expect(await pickDesktopHotBackupArchiveFile()).toBeNull()
    expect(await pickDesktopHotBackupRestoreDir()).toBeNull()
    await expect(verifyDesktopDataDirectory()).rejects.toThrow(/desktop application/i)
  })
})
