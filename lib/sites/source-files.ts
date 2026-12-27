/**
 * The files of a Site's project, on this machine.
 *
 * Everything goes through the Host's workspace commands, which confine a path
 * to its root. The webview's own file plugin is not an alternative: picking a
 * folder grants it one level, and its wildcards skip names that start with a
 * dot, so `.cognia/hosting.json` was refused in the packaged app.
 *
 * Always the local Host. A Site builds and publishes from this machine even
 * while the rest of the app is pointed at a remote one.
 *
 * Paths are relative to `root`, with forward slashes.
 */
import {
  readWorkspaceFile,
  readWorkspaceFileVerified,
  statWorkspaceFile,
  type WorkspaceFileChunk,
} from "@/lib/files/workspace-fs"
import type { RawWorkspaceEntry } from "@/lib/files/types"
import { localTransport } from "@/lib/tauri/transport-instance"
import type { SiteProjectRow } from "@cognia/plugin-contract/types/sites"

export interface SiteSourceStat {
  exists: boolean
  isDir: boolean
  isSymlink?: boolean
  size: number
  mtimeMs: number | null
}

export interface SiteSourceEntry {
  path: string
  isDir: boolean
}

export interface SiteSourceFiles {
  stat: (path: string) => Promise<SiteSourceStat>
  readText: (path: string) => Promise<string>
  /** `size` is what `stat` just reported; a file that changes underneath is refused. */
  readBytes: (path: string, size: number) => Promise<Uint8Array>
  /** What is directly inside a folder, ignored by Git or not. */
  list: (folder: string) => Promise<SiteSourceEntry[]>
  /** Creates missing parent folders. */
  write: (path: string, contents: string) => Promise<void>
}

export type OpenSiteSource = (root: string) => SiteSourceFiles

export const openSiteSource: OpenSiteSource = (root) => ({
  stat: (path) => statWorkspaceFile(root, path, localTransport),
  readText: (path) => readWorkspaceFile(root, path, undefined, localTransport),
  readBytes: (path, size) =>
    readWorkspaceFileVerified({
      root,
      relPath: path,
      expectedSize: size,
      readChunk: (_root, relPath, offset, length) =>
        localTransport.call<WorkspaceFileChunk>("fs_read_workspace_file_chunk", {
          root,
          relPath,
          offset,
          length,
        }),
    }),
  list: async (folder) => {
    const entries = await localTransport.call<RawWorkspaceEntry[]>("fs_list_workspace_dir", {
      root,
      relPath: folder,
      includeIgnored: true,
    })
    return entries.map((entry) => ({ path: entry.rel_path, isDir: entry.is_dir }))
  },
  write: async (path, contents) => {
    await localTransport.call("fs_write_workspace_file", { root, relPath: path, content: contents })
  },
})

/** A path inside the Site's own folder, as a path from its source root. */
export function siteSourcePath(site: Pick<SiteProjectRow, "sourceSubpath">, path: string): string {
  return site.sourceSubpath ? `${site.sourceSubpath}/${path}` : path
}

/**
 * The Site's own folder as an absolute path, for a process to start in. A
 * forward slash separates folders on Windows too, so nothing has to ask the
 * Host to join two strings.
 */
export function siteSourceDir(site: Pick<SiteProjectRow, "sourceRoot" | "sourceSubpath">): string {
  return site.sourceSubpath
    ? `${site.sourceRoot.replace(/[\\/]+$/, "")}/${site.sourceSubpath}`
    : site.sourceRoot
}
