import {
  createWorkspaceDir,
  listWorkspaceDir,
  readWorkspaceFileBase64,
  readWorkspaceFileVersioned,
  renameWorkspaceEntry,
  restoreWorkspaceTrash,
  trashWorkspaceEntry,
  writeWorkspaceFileChecked,
} from "@/lib/files/workspace-fs"

/**
 * The workspace file operations the granted-workspaces page uses: each one a
 * command a `files.read` or `files.write` grant authorizes on the Host
 * (`WorkspaceCapability::for_command`). Injectable so tests drive the page
 * without a Host.
 */
export interface GrantedWorkspaceFs {
  listDir: typeof listWorkspaceDir
  readText: typeof readWorkspaceFileVersioned
  readBase64: typeof readWorkspaceFileBase64
  writeChecked: typeof writeWorkspaceFileChecked
  createDir: typeof createWorkspaceDir
  rename: typeof renameWorkspaceEntry
  trash: typeof trashWorkspaceEntry
  restore: typeof restoreWorkspaceTrash
}

export const defaultGrantedWorkspaceFs: GrantedWorkspaceFs = {
  listDir: listWorkspaceDir,
  readText: readWorkspaceFileVersioned,
  readBase64: readWorkspaceFileBase64,
  writeChecked: writeWorkspaceFileChecked,
  createDir: createWorkspaceDir,
  rename: renameWorkspaceEntry,
  trash: trashWorkspaceEntry,
  restore: restoreWorkspaceTrash,
}

/** Join a folder and an entry name into a workspace-relative path. */
export function joinRelPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name
}

/** The folder holding `relPath` (`""` for the workspace root). */
export function parentRelPath(relPath: string): string {
  const index = relPath.lastIndexOf("/")
  return index < 0 ? "" : relPath.slice(0, index)
}

/** The last segment of `relPath`. */
export function baseName(relPath: string): string {
  return relPath.slice(relPath.lastIndexOf("/") + 1)
}

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  svg: "image/svg+xml",
}

/** The image MIME type `relPath` previews as, or `null` for a text file. */
export function imageMimeOf(relPath: string): string | null {
  const name = baseName(relPath)
  const dot = name.lastIndexOf(".")
  if (dot <= 0) return null
  return IMAGE_MIME[name.slice(dot + 1).toLowerCase()] ?? null
}

/** The largest text file the page opens in its editor. */
export const TEXT_PREVIEW_MAX_BYTES = 1024 * 1024
/** The largest image the page previews. */
export const IMAGE_PREVIEW_MAX_BYTES = 8 * 1024 * 1024
