/**
 * Shared Node filesystem adapters for CLI discovery and local state modules.
 */

import { randomBytes } from "node:crypto"
import nodeFsSync from "node:fs"
import nodeFs from "node:fs/promises"
import path from "node:path"

/** Read a UTF-8 file synchronously, returning `null` when it does not exist. */
export function readTextFileOrNull(filePath: string): string | null {
  try {
    return nodeFsSync.readFileSync(filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

/** Read a UTF-8 file asynchronously, returning `null` when it does not exist. */
export async function readTextFileOrNullAsync(filePath: string): Promise<string | null> {
  try {
    return await nodeFs.readFile(filePath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

/**
 * Write a UTF-8 string or raw bytes atomically via a private sibling temp file
 * (`O_EXCL`), `fsyncSync`, and `renameSync`, cleaning up the temp file on failure.
 */
export function writeAtomicFileSync(
  target: string,
  content: string | Uint8Array,
  mode = 0o600,
  beforePublish?: () => void
): void {
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  let fd: number | null = null
  try {
    fd = nodeFsSync.openSync(
      tmp,
      nodeFsSync.constants.O_WRONLY | nodeFsSync.constants.O_CREAT | nodeFsSync.constants.O_EXCL,
      mode
    )
    if (typeof content === "string") {
      nodeFsSync.writeFileSync(fd, content, "utf8")
    } else {
      nodeFsSync.writeFileSync(fd, content)
    }
    nodeFsSync.fsyncSync(fd)
    nodeFsSync.closeSync(fd)
    fd = null
    if (process.platform !== "win32") {
      nodeFsSync.chmodSync(tmp, mode)
    }
    beforePublish?.()
    nodeFsSync.renameSync(tmp, target)
  } catch (error) {
    if (fd !== null) {
      try {
        nodeFsSync.closeSync(fd)
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      nodeFsSync.rmSync(tmp, { force: true })
    } catch {
      // Ignore cleanup errors.
    }
    throw error
  }
}

/**
 * Async variant of {@link writeAtomicFileSync}: creates a sibling temp file
 * with `O_EXCL`, syncs to disk, sets permissions, and renames atomically.
 */
export async function writeAtomicFileAsync(
  target: string,
  content: string | Uint8Array,
  mode = 0o600,
  beforePublish?: () => void | Promise<void>
): Promise<void> {
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  let handle: nodeFs.FileHandle | null = null
  try {
    handle = await nodeFs.open(
      tmp,
      nodeFsSync.constants.O_WRONLY | nodeFsSync.constants.O_CREAT | nodeFsSync.constants.O_EXCL,
      mode
    )
    if (typeof content === "string") {
      await handle.writeFile(content, "utf8")
    } else {
      await handle.writeFile(content)
    }
    await handle.sync()
    await handle.close()
    handle = null
    if (process.platform !== "win32") {
      await nodeFs.chmod(tmp, mode)
    }
    await beforePublish?.()
    await nodeFs.rename(tmp, target)
  } catch (error) {
    if (handle !== null) {
      try {
        await handle.close()
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      await nodeFs.rm(tmp, { force: true })
    } catch {
      // Ignore cleanup errors.
    }
    throw error
  }
}

/** Minimal async filesystem surface used by discovery modules. */
export interface AsyncDiscoveryFs {
  exists(path: string): Promise<boolean>
  readDir(path: string): Promise<string[]>
  readText(path: string): Promise<string>
}

export const defaultAsyncDiscoveryFs: AsyncDiscoveryFs = {
  async exists(p) {
    try {
      await nodeFs.access(p)
      return true
    } catch {
      return false
    }
  },
  async readDir(p) {
    try {
      return await nodeFs.readdir(p)
    } catch {
      return []
    }
  },
  readText: (p) => nodeFs.readFile(p, "utf8"),
}

/** Minimal synchronous text-file surface used by CLI state overlays. */
export interface SyncStateFs {
  exists(path: string): boolean
  readText(path: string): string
  writeText(path: string, data: string): void
}

export const defaultSyncStateFs: SyncStateFs = {
  exists: (p) => nodeFsSync.existsSync(p),
  readText: (p) => nodeFsSync.readFileSync(p, "utf8"),
  writeText: (p, data) => {
    nodeFsSync.mkdirSync(path.dirname(p), { recursive: true })
    nodeFsSync.writeFileSync(p, data, "utf8")
  },
}
