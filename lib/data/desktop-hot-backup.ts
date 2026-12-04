import { isTauri } from "@/lib/platform/detect"

export interface DesktopHotBackupReport {
  backupId: string
  archivePath: string
  manifestSha256: string
  sizeBytes: number
  fileCount: number
  databaseCount: number
  verified: boolean
  createdAt: string
}

export interface DesktopHotBackupRestoreResult {
  recoveryPointId: string
  destination: string
  manifestSha256: string
  fileCount: number
  readOnlySmoke: boolean
}

export interface DesktopRootVerificationResult {
  label: string
  directory: string
  ok: boolean
  fileCount: number
  sqliteIntegrity: boolean
  checks: string[]
  error?: string | null
}

export interface DesktopDataVerificationResult {
  dataDirectory: string
  fileCount: number
  sqliteIntegrity: boolean
  checks: string[]
  rootResults?: DesktopRootVerificationResult[]
}

export const DESKTOP_HOT_BACKUP_EXTENSION = "cgdh"
export const DESKTOP_HOT_BACKUP_MIN_PASSPHRASE_LEN = 8

export function defaultDesktopHotBackupFileName(now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19)
  return `cognia-desktop-hot-backup-${stamp}.${DESKTOP_HOT_BACKUP_EXTENSION}`
}

async function tauriInvoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    throw new Error("Desktop hot backup requires the Cognia desktop application.")
  }
  const { invoke } = await import("@tauri-apps/api/core")
  return invoke<T>(command, args)
}

export async function pickDesktopHotBackupSavePath(
  defaultPath = defaultDesktopHotBackupFileName()
): Promise<string | null> {
  if (!isTauri()) return null
  const { save } = await import("@tauri-apps/plugin-dialog")
  const selected = await save({
    defaultPath,
    filters: [{ name: "Cognia Desktop Hot Backup", extensions: [DESKTOP_HOT_BACKUP_EXTENSION] }],
  })
  return typeof selected === "string" && selected.trim().length > 0 ? selected : null
}

export async function pickDesktopHotBackupArchiveFile(): Promise<string | null> {
  if (!isTauri()) return null
  const { open } = await import("@tauri-apps/plugin-dialog")
  const selected = await open({
    multiple: false,
    directory: false,
    filters: [{ name: "Cognia Desktop Hot Backup", extensions: [DESKTOP_HOT_BACKUP_EXTENSION] }],
  })
  return typeof selected === "string" && selected.trim().length > 0 ? selected : null
}

export async function pickDesktopHotBackupRestoreDir(): Promise<string | null> {
  if (!isTauri()) return null
  const { open } = await import("@tauri-apps/plugin-dialog")
  const selected = await open({
    multiple: false,
    directory: true,
  })
  return typeof selected === "string" && selected.trim().length > 0 ? selected : null
}

export async function createDesktopHotBackup(
  destinationFile: string,
  passphrase: string
): Promise<DesktopHotBackupReport> {
  if (passphrase.length < DESKTOP_HOT_BACKUP_MIN_PASSPHRASE_LEN) {
    throw new Error(
      `Passphrase must be at least ${DESKTOP_HOT_BACKUP_MIN_PASSPHRASE_LEN} characters.`
    )
  }
  return tauriInvoke<DesktopHotBackupReport>("desktop_hot_backup_create", {
    destinationFile,
    passphrase,
  })
}

export async function restoreDesktopHotBackup(
  archiveFile: string,
  destinationDir: string,
  passphrase: string,
  readOnlySmoke = true
): Promise<DesktopHotBackupRestoreResult> {
  if (!passphrase) {
    throw new Error("Passphrase is required to restore a desktop hot backup.")
  }
  return tauriInvoke<DesktopHotBackupRestoreResult>("desktop_hot_backup_restore", {
    archiveFile,
    destinationDir,
    passphrase,
    readOnlySmoke,
  })
}

export async function verifyDesktopDataDirectory(
  dataDirectory?: string
): Promise<DesktopDataVerificationResult> {
  return tauriInvoke<DesktopDataVerificationResult>("desktop_hot_backup_verify", {
    dataDirectory: dataDirectory ?? null,
  })
}
