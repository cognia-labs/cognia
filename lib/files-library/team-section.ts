/**
 * The team files location inside the Files page (ADR-0262): its place,
 * its folder ids and what each lens means there.
 *
 * A team place is a path, and the page's folder machinery (tiles, the
 * breadcrumb, the move dialog, drops) works on `LibraryFolder` ids, so a team
 * folder's id encodes its workspace and path and every place that turns a
 * folder into a section asks `folderSection`. Which folder is at that path is
 * `FilesFolderMeta`'s to say.
 *
 * Files owns these ids and the section; the team files module only fills the
 * location (`types/modules/ports/team-files.ts`).
 */

import type { TeamFileView } from "@/types/team-files"

import type { FilesHeldBack } from "./ops"
import type { FilesLens, FilesSection, FilesTeamSection } from "@/types/files-library/places"

const TEAM_FOLDER_PREFIX = "team-folder:"

/** The `LibraryFolder` id of a team folder; `path` `""` is the workspace root. */
export function teamFolderId(workspaceId: string, path: string): string {
  return `${TEAM_FOLDER_PREFIX}${encodeURIComponent(workspaceId)}:${encodeURIComponent(path)}`
}

/** The workspace and path a team folder id names, or null for any other id. */
export function parseTeamFolderId(id: string): { workspaceId: string; path: string } | null {
  if (!id.startsWith(TEAM_FOLDER_PREFIX)) return null
  const rest = id.slice(TEAM_FOLDER_PREFIX.length)
  const colon = rest.indexOf(":")
  if (colon <= 0) return null
  try {
    return {
      workspaceId: decodeURIComponent(rest.slice(0, colon)),
      path: decodeURIComponent(rest.slice(colon + 1)),
    }
  } catch {
    return null
  }
}

/** The place a folder opens: a team folder's location, or a local folder. */
export function folderSection(folderId: string): FilesSection {
  const team = parseTeamFolderId(folderId)
  return team
    ? { kind: "team", workspaceId: team.workspaceId, path: team.path }
    : { kind: "folder", folderId }
}

/** The folder id a team place stands in (its current folder). */
export function teamSectionFolderId(section: FilesTeamSection): string {
  return teamFolderId(section.workspaceId, section.path)
}

/** The parent of a team path; the root's parent is the root. */
export function teamParentPath(path: string): string {
  const index = path.lastIndexOf("/")
  return index < 0 ? "" : path.slice(0, index)
}

/**
 * The place to show after a team folder at `from` went to `to` (renamed or
 * moved; `to` null when it went to the Trash): the same folder, or one below
 * it, at its new path, or its old parent once it is gone. Null when the place
 * in view was not inside it.
 */
export function rebaseTeamSection(
  section: FilesSection,
  workspaceId: string,
  from: string,
  to: string | null
): FilesTeamSection | null {
  if (section.kind !== "team" || section.trash === true) return null
  if (section.workspaceId !== workspaceId || !from) return null
  if (section.path !== from && !section.path.startsWith(`${from}/`)) return null
  if (to === null) return { kind: "team", workspaceId, path: teamParentPath(from) }
  return { kind: "team", workspaceId, path: `${to}${section.path.slice(from.length)}` }
}

/** The item key of a team file: one per workspace entry, never a local key. */
export function teamEntryKey(workspaceId: string, entryId: string): string {
  return `team:${workspaceId}:${entryId}`
}

/** The workspace and entry a team file's item key names, or null for any other key. */
export function parseTeamEntryKey(key: string): { workspaceId: string; entryId: string } | null {
  const match = /^team:([^:]+):([^:]+)$/.exec(key)
  return match ? { workspaceId: match[1]!, entryId: match[2]! } : null
}

/**
 * Lenses the team location holds back in its first version (CLAUDE.md rule
 * 7, ADR-0262): there are no favorites on team files yet. The lens row
 * shows Favorites inert with this reason, and a test pins it.
 */
export const TEAM_FILES_FAVORITES_HELD_BACK: FilesHeldBack = {
  reason: "team-files-favorites",
  remedy: "none",
}

/**
 * What a lens asks the server for inside the team location. There is no
 * suggestion ranking on team files, so Suggested reads as "All" there (the
 * whole folder) and Favorites is held back; the other three are the server's
 * views on each file's current version.
 */
export function teamViewForLens(lens: FilesLens): TeamFileView | FilesHeldBack {
  switch (lens) {
    case "suggested":
      return "all"
    case "favorites":
      return TEAM_FILES_FAVORITES_HELD_BACK
    case "mine":
      return "mine"
    case "shared":
      return "others"
    case "ai":
      return "agent"
  }
}
