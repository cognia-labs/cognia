/**
 * Team files as the Files page draws them (ADR-0262): a listing's files
 * become `FilesEntry` cards marked `team`, its folders become `LibraryFolder`
 * rows with team folder ids, and the server's refusals become `files.errors.*`
 * codes. Pure; the location's backend (`hooks/team-files/`) feeds it.
 */

import type { LibraryFolder } from "@/lib/db/files-library-types"
import {
  FilesBackendError,
  type FilesCapabilities,
  type FilesHeldBack,
  type FilesTarget,
  type FilesTrashedFolder,
  type FilesVersion,
} from "@/lib/files-library/ops"
import {
  parseTeamFolderId,
  teamEntryKey,
  teamFolderId,
  teamParentPath,
} from "@/lib/files-library/team-section"
import type { FilesAccess, FilesEntry } from "@/lib/files-library/types"
import type { WorkspaceRole } from "@/types/identity"
import type {
  TeamFileEntry,
  TeamFileFolder,
  TeamFileTrashedFolder,
  TeamFileVersionWithPins,
} from "@/types/team-files"

import { isTeamFilesError, type TeamFilesErrorKind } from "./errors"

/** Who is looking: their user id decides "mine" and "shared with me". */
export interface TeamFilesViewer {
  userId: string
}

/** A team file as a Files card. Its folder is its parent path's team folder. */
export function teamFileToFilesEntry(entry: TeamFileEntry, viewer: TeamFilesViewer): FilesEntry {
  const version = entry.currentVersion
  const parent = teamParentPath(entry.path)
  const byAgent = version.uploadMethod === "agent"
  return {
    key: teamEntryKey(entry.workspaceId, entry.id),
    kind: "upload",
    sourceId: entry.id,
    title: entry.name,
    sourceTitle: entry.name,
    mediaType: version.mediaType,
    byteSize: version.byteLength,
    projectIds: [],
    sessionIds: [],
    // "Shared with me" as the server's `others` view reads it: a person other
    // than the viewer (or one no longer known) uploaded the current version.
    sharedWithMe: !byAgent && version.uploadedByUserId !== viewer.userId,
    creator: byAgent ? "ai" : "user",
    originAlive: true,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    folderId: teamFolderId(entry.workspaceId, parent),
    ownedByFiles: false,
    hidden: false,
    ...(entry.trashedAt !== null ? { trashedAt: entry.trashedAt } : {}),
    contentHash: version.sha256,
    team: {
      workspaceId: entry.workspaceId,
      entryId: entry.id,
      path: entry.path,
      revision: entry.revision,
      ...(entry.access !== undefined ? { access: entry.access } : {}),
      version: {
        id: version.id,
        byteLength: version.byteLength,
        sha256: version.sha256,
        mediaType: version.mediaType,
      },
    },
    searchText: `${entry.name}\n${version.mediaType}`.toLowerCase(),
  }
}

/** A team folder as a `LibraryFolder`: its id names the workspace and path. */
export function teamFolderRow(
  workspaceId: string,
  path: string,
  name: string,
  updatedAt: number
): LibraryFolder {
  return {
    id: teamFolderId(workspaceId, path),
    name,
    // The workspace root has no parent among the page's folders.
    parentFolderId: path ? teamFolderId(workspaceId, teamParentPath(path)) : "",
    createdAt: updatedAt,
    updatedAt,
  }
}

/**
 * The folders on the way down to `path`: the workspace root (named after the
 * workspace) and every folder above and at `path`. The breadcrumb, the move
 * dialog and the header title read them.
 */
export function teamFolderChain(
  workspaceId: string,
  workspaceName: string,
  path: string,
  now: number
): LibraryFolder[] {
  const chain = [teamFolderRow(workspaceId, "", workspaceName, now)]
  if (!path) return chain
  const segments = path.split("/")
  for (let index = 0; index < segments.length; index++) {
    chain.push(
      teamFolderRow(workspaceId, segments.slice(0, index + 1).join("/"), segments[index]!, now)
    )
  }
  return chain
}

/** A folder in the Trash as the page lists it, with its contents where a Trash listing counted them. */
export function teamTrashedFolder(
  folder: TeamFileFolder & Partial<Pick<TeamFileTrashedFolder, "entryCount" | "folderCount">>
): FilesTrashedFolder {
  const { entryCount, folderCount } = folder
  return {
    id: folder.id,
    name: folder.name,
    path: folder.path,
    trashedAt: folder.trashedAt ?? folder.updatedAt,
    ...(folder.trashedByUserId ? { trashedBy: folder.trashedByUserId } : {}),
    revision: folder.revision,
    ...(entryCount !== undefined && folderCount !== undefined
      ? { contents: { files: entryCount, folders: folderCount } }
      : {}),
    ...(folder.restricted ? { restricted: true } : {}),
    ...(folder.access !== undefined ? { access: folder.access } : {}),
  }
}

/** A version as the preview's version list shows it. */
export function teamVersionToFilesVersion(version: TeamFileVersionWithPins): FilesVersion {
  return {
    id: version.id,
    byteLength: version.byteLength,
    sha256: version.sha256,
    mediaType: version.mediaType,
    createdAt: version.createdAt,
    uploadedBy: version.uploadedByUserId,
    method: version.uploadMethod,
    ...(version.promotedFromVersionId ? { promotedFrom: version.promotedFromVersionId } : {}),
    current: version.current,
    pinnedBy: version.pins.length,
  }
}

/** Newest first, as the version list reads. */
export function sortVersionsNewestFirst(versions: readonly FilesVersion[]): FilesVersion[] {
  return [...versions].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
}

const ERROR_CODES: Record<TeamFilesErrorKind, string> = {
  unauthorized: "team_files_unauthorized",
  forbidden: "team_files_forbidden",
  quota: "team_files_quota",
  disabled: "team_files_disabled",
  feature_unavailable: "team_files_feature_unavailable",
  not_found: "team_files_not_found",
  conflict: "team_files_conflict",
  too_large: "team_files_too_large",
  invalid: "team_files_invalid",
  rate_limited: "team_files_rate_limited",
  range: "team_files_unavailable",
  unavailable: "team_files_unavailable",
}

/** Conflict reasons with their own wording (`crates/cognia-collab-server/src/team_files.rs`). */
const CONFLICT_CODES: Record<string, string> = {
  exists: "team_files_path_taken",
  path_occupied: "team_files_path_taken",
  folder_clash: "team_files_folder_clash",
  into_itself: "team_files_into_itself",
  pinned: "team_files_pinned",
  not_trashed: "team_files_not_trashed",
  folder_changed: "team_files_folder_changed",
  access_request_exists: "team_files_access_request_exists",
  resource_unavailable: "team_files_resource_unavailable",
  workspace_archived: "team_files_workspace_archived",
  workspace_retired: "team_files_workspace_retired",
}

/** The `files.errors.*` code of a team files failure; anything else reads as unavailable. */
export function teamFilesErrorCode(error: unknown): string {
  if (error instanceof FilesBackendError) return error.code
  if (isTeamFilesError(error)) {
    // Only a folder write answers with a folder: it was renamed, moved or deleted since.
    if (error.reason === "revision_mismatch" && error.folder) return "team_files_folder_changed"
    if (error.kind === "conflict" && error.reason && CONFLICT_CODES[error.reason]) {
      return CONFLICT_CODES[error.reason]!
    }
    if (error.kind === "forbidden" && error.reason === "restricted_folder") {
      return "team_files_restricted_folder"
    }
    return ERROR_CODES[error.kind]
  }
  return "team_files_unavailable"
}

/** Refusals after which nothing read from the place or item may stay on screen. */
const DENIED_CODES = new Set([
  "team_files_forbidden",
  "team_files_restricted_folder",
  "team_files_unauthorized",
  "team_files_disabled",
  "team_files_feature_unavailable",
  "team_files_not_found",
  "team_files_signed_out",
])

/** Whether a failure takes away what was read before it, and is not just a failed try. */
export function teamFilesDenied(code: string): boolean {
  return DENIED_CODES.has(code)
}

/** Run a team files call; its failure comes out as a `FilesBackendError` the page can word. */
export async function inFilesTerms<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error
    if (error instanceof FilesBackendError) throw error
    throw new FilesBackendError(teamFilesErrorCode(error), { cause: error })
  }
}

/**
 * What a team place holds back (CLAUDE.md rule 7, ADR-0262). Each is
 * labeled where its entry point is drawn (`files.heldBack.<reason>`) and
 * pinned by a test.
 */
export const TEAM_FILES_HELD_BACK = {
  /** Favorites, tags, smart collections, folder colors: not in the first version. */
  organize: { reason: "team-files-organize", remedy: "none" },
  /** "Duplicate": upload it again under another name instead. */
  duplicate: { reason: "team-files-duplicate", remedy: "none" },
  /** Share links: team files are shared by workspace membership. */
  share: { reason: "team-files-share", remedy: "none" },
  /** Canvas documents and templates live in this library, not in a workspace. */
  createDocuments: { reason: "team-files-documents", remedy: "none" },
  /** A phone reads team files only. */
  phone: { reason: "team-files-phone", remedy: "desktop" },
  /** A Viewer of the workspace reads only. */
  viewer: { reason: "team-files-viewer", remedy: "none" },
  /** This person was given reading only, here or for this one item. */
  readAccess: { reason: "team-files-read-access", remedy: "none" },
  /** The item takes changes, the folder it is in does not. */
  folderAccess: { reason: "team-files-folder-access", remedy: "none" },
  /** *Shared with me* gathers items; nothing is added to it. */
  sharedPlace: { reason: "team-files-shared-place", remedy: "none" },
  /** What was found from another place is renamed, moved and filed in its own workspace. */
  otherWorkspace: { reason: "team-files-other-workspace", remedy: "none" },
  /** The rollout stopped changes (read-only state). */
  readOnly: { reason: "team-files-read-only", remedy: "none" },
  /** The rollout takes changes to files that exist and no new ones. */
  existingOnly: { reason: "team-files-existing-only", remedy: "none" },
  /** The workspace is archived or retired. */
  archived: { reason: "team-files-archived", remedy: "none" },
  /** Ending trashed files for good takes a Maintainer. */
  maintainer: { reason: "team-files-maintainer", remedy: "none" },
} as const satisfies Record<string, FilesHeldBack>

/** A workspace and this person in it, as far as they are known. */
export interface TeamStanding {
  phone: boolean
  role: WorkspaceRole | null
  featureState: "available" | "existing-only" | "read-only" | "off" | null
  archived: boolean
}

/** Why changes are held back for this person here, or null when they may change files. */
export function teamWriteHeldBack(input: TeamStanding, access?: FilesAccess): FilesHeldBack | null {
  if (input.phone) return TEAM_FILES_HELD_BACK.phone
  if (input.archived) return TEAM_FILES_HELD_BACK.archived
  if (input.featureState === "read-only" || input.featureState === "off") {
    return TEAM_FILES_HELD_BACK.readOnly
  }
  // The server's answer counts grants and restrictions; the role is a guess
  // for when it gave none.
  const mayWrite = access === undefined ? input.role !== "viewer" : atLeastWrite(access)
  if (mayWrite) return null
  return input.role === "viewer" ? TEAM_FILES_HELD_BACK.viewer : TEAM_FILES_HELD_BACK.readAccess
}

function atLeastWrite(access: FilesAccess): boolean {
  return access === "write" || access === "manage"
}

/**
 * Why a new path is held back: whatever holds back changes, and the rollout
 * state that admits versions of existing files only. The server draws the same
 * line (`Requirement::New` against `Requirement::Write`).
 */
export function teamCreateHeldBack(
  input: TeamStanding,
  access?: FilesAccess
): FilesHeldBack | null {
  return (
    teamWriteHeldBack(input, access) ??
    (input.featureState === "existing-only" ? TEAM_FILES_HELD_BACK.existingOnly : null)
  )
}

/**
 * The changes this person may make to something they have `access` to; with no
 * `access`, to what their role alone opens.
 */
export function teamChangeCapabilities(
  input: TeamStanding,
  access?: FilesAccess
): Required<Pick<FilesCapabilities, "write" | "createFiles" | "deleteForever">> {
  const write = teamWriteHeldBack(input, access)
  const maintainer =
    access === undefined ? input.role === null || input.role === "maintainer" : access === "manage"
  return {
    write: write ?? true,
    createFiles: teamCreateHeldBack(input, access) ?? true,
    deleteForever: write ?? (maintainer ? true : TEAM_FILES_HELD_BACK.maintainer),
  }
}

/** What a team files place knows about what is open to this person in it. */
export interface TeamPlaceAccess {
  /** What the place itself offers; an item's changes replace its own. */
  capabilities: FilesCapabilities
  /** The place's workspace; empty for *Shared with me*, which is in none. */
  workspaceId: string
  standingIn(workspaceId: string): TeamStanding
  /** Access to a folder, where a listing said. */
  folderAccess(workspaceId: string, path: string): FilesAccess | undefined
}

type ItemChanges = Required<
  Pick<FilesCapabilities, "write" | "createFiles" | "relocate" | "deleteForever">
>

const ITEM_CHANGES = ["write", "createFiles", "relocate", "deleteForever"] as const

/** One item at `path`, by the access to it and to the folder it is in. */
function itemChanges(
  place: TeamPlaceAccess,
  item: { workspaceId: string; path: string; access: FilesAccess | undefined }
): ItemChanges {
  const changes = teamChangeCapabilities(place.standingIn(item.workspaceId), item.access)
  const container = place.folderAccess(item.workspaceId, teamParentPath(item.path))
  let relocate = changes.write
  if (relocate === true) {
    if (item.workspaceId !== place.workspaceId) relocate = TEAM_FILES_HELD_BACK.otherWorkspace
    else if (container !== undefined && !atLeastWrite(container)) {
      relocate = TEAM_FILES_HELD_BACK.folderAccess
    }
  }
  return { ...changes, relocate }
}

/**
 * What this person may do with items of a team files place: each by its own
 * access, as the server judges it. A selection offers what any of it takes.
 */
export function teamTargetCapabilities(
  place: TeamPlaceAccess,
  target: FilesTarget
): FilesCapabilities {
  if ("trashedFolder" in target) {
    const { path, access } = target.trashedFolder
    return {
      ...place.capabilities,
      ...itemChanges(place, { workspaceId: place.workspaceId, path, access }),
    }
  }
  if ("folderId" in target) {
    const folder = parseTeamFolderId(target.folderId)
    if (!folder) return place.capabilities
    if (folder.workspaceId !== place.workspaceId) {
      const elsewhere = TEAM_FILES_HELD_BACK.otherWorkspace
      return {
        ...place.capabilities,
        write: elsewhere,
        createFiles: elsewhere,
        relocate: elsewhere,
        deleteForever: elsewhere,
      }
    }
    const access = place.folderAccess(folder.workspaceId, folder.path)
    return { ...place.capabilities, ...itemChanges(place, { ...folder, access }) }
  }
  const items = target.entries.flatMap((entry) =>
    entry.team ? [itemChanges(place, { ...entry.team, access: entry.team.access })] : []
  )
  const first = items[0]
  if (!first) return place.capabilities
  const changes = { ...first }
  for (const key of ITEM_CHANGES) {
    if (items.some((item) => item[key] === true)) changes[key] = true
  }
  return { ...place.capabilities, ...changes }
}
