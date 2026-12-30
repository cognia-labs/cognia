/**
 * Host filesystem seam for the local backup path of the scheduled `backup`
 * executor. Mirrors the interval scheduler's `BackupFilesystem` injection
 * (`lib/data/backup-scheduler.ts`) so the same executor writes to disk on the
 * desktop (Tauri plugin-fs under `appDataDir()/backups`) and on the headless
 * Node backend (Node adapter installed by the `backup-scheduler` headless
 * runtime, directory = `backupAutoSchedule.dirPath`).
 *
 * Hosts without a filesystem (browser, mobile webview) resolve to `null` and
 * the executor reports a clear error for the local backup path.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { IntervalBackupPermit } from "./backup-interval"
import { isTauri } from "@/lib/platform/detect"
import { getSettings } from "@/lib/db/settings"
import type { BackupFilesystem } from "./backup-scheduler"

export interface BackupHostFilesystem {
  filesystem: BackupFilesystem
  /** Directory the local backup path writes into, or `null` when the host has none configured. */
  resolveBackupDir(settings?: AppSettings): Promise<string | null>
  /** Join a directory and file name with the host's separator. */
  join(dir: string, name: string): string
  /** Where the adapter comes from — for diagnostics/tests. */
  kind: "tauri" | "injected"
}

let injected: BackupHostFilesystem | null = null

/**
 * Install a host filesystem (headless Node backend, tests). Pass `null` to remove.
 * Returns a disposer that removes it again.
 */
export function setBackupHostFilesystem(host: BackupHostFilesystem | null): () => void {
  injected = host
  return () => {
    if (injected === host) injected = null
  }
}

function joinPosixOrWindows(dir: string, name: string): string {
  const sep = dir.includes("\\") ? "\\" : "/"
  return `${dir.replace(/[/\\]+$/, "")}${sep}${name}`
}

export function createTauriBackupFilesystem(): BackupFilesystem {
  return {
    async writeStream(...args) {
      return (await import("@/lib/files/file-bridge")).writeBackupStreamFile(...args)
    },
    async writeTextFile(path, contents) {
      const { writeTextFile } = await import("@tauri-apps/plugin-fs")
      await writeTextFile(path, contents)
    },
    async readDirNames(path) {
      const { readDir } = await import("@tauri-apps/plugin-fs")
      const entries = await readDir(path)
      return entries.flatMap((entry) => (entry.name ? [entry.name] : []))
    },
    async remove(path) {
      const { remove } = await import("@tauri-apps/plugin-fs")
      await remove(path)
    },
    async statSize(path) {
      try {
        const { stat } = await import("@tauri-apps/plugin-fs")
        const info = await stat(path)
        return typeof info.size === "number" ? info.size : null
      } catch {
        return null
      }
    },
  }
}

async function createTauriBackupHost(): Promise<BackupHostFilesystem> {
  const [{ appDataDir, join }, fs] = await Promise.all([
    import("@tauri-apps/api/path"),
    import("@tauri-apps/plugin-fs"),
  ])
  return {
    kind: "tauri",
    filesystem: createTauriBackupFilesystem(),
    async resolveBackupDir() {
      const root = await appDataDir()
      const dir = await join(root, "backups")
      try {
        await fs.mkdir(dir, { recursive: true })
      } catch {
        // Directory already exists or can't be created — `writeTextFile` will
        // surface a useful error if the path is genuinely unwritable.
      }
      return dir
    },
    join: joinPosixOrWindows,
  }
}

function configuredBackupDir(settings: AppSettings) {
  return settings.backupAutoSchedule?.dirPath?.trim() || null
}

export function backupDirectoryPermit(
  host: BackupHostFilesystem,
  dir: string
): IntervalBackupPermit | undefined {
  if (host.kind !== "injected") return
  return (settings) => injected === host && configuredBackupDir(settings) === dir
}

/**
 * Build the injected-host adapter used by the headless Node backend: the Node
 * filesystem from the runtime context, directory from `backupAutoSchedule`.
 */
export function createInjectedBackupHost(filesystem: BackupFilesystem): BackupHostFilesystem {
  return {
    kind: "injected",
    filesystem,
    async resolveBackupDir(settings) {
      try {
        return configuredBackupDir(settings ?? (await getSettings()))
      } catch {
        return null
      }
    },
    join: joinPosixOrWindows,
  }
}

/** The host filesystem for this process, or `null` when there is none. */
export async function resolveBackupHostFilesystem(): Promise<BackupHostFilesystem | null> {
  if (injected) return injected
  if (isTauri()) return createTauriBackupHost()
  return null
}
