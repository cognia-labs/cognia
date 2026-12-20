/**
 * Shared Node filesystem adapters for CLI discovery and local state modules.
 */

import nodeFsSync from "node:fs"
import nodeFs from "node:fs/promises"
import path from "node:path"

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
