/**
 * The Files page's places and lenses (ADR-0223, ADR-0262), as types only, so
 * the `team-files` port contract and the module's own code share them without
 * the contract importing `lib/files-library/`. The lists and helpers over them
 * stay in `lib/files-library/types.ts`.
 */

/**
 * Where to look (ADR-0223): the sidebar's places. A place combines with any
 * lens; the Trash ignores lenses.
 */
export type FilesSection =
  | { kind: "all" }
  | { kind: "group"; group: FilesTypeGroup }
  | { kind: "folder"; folderId: string }
  | { kind: "collection"; collectionId: string }
  | { kind: "recent" }
  | { kind: "trash" }
  | FilesTeamSection

/**
 * A folder of a team files workspace (ADR-0262), or its Trash. Team files
 * live only here: All, Recents, the type groups and search never list them.
 * `path` is the normalized folder path, `""` for the workspace root.
 */
export interface FilesTeamSection {
  kind: "team"
  workspaceId: string
  path: string
  trash?: boolean
  /** Grant-backed org-wide "Shared with me" inbox. */
  sharedWithMe?: boolean
}

/**
 * The sidebar's type groups, by what an item is rather than its file format.
 * `workspace` holds the files agents left on disk (ADR-0223 §8), which show
 * nowhere else until the person keeps one (see `lib/files-library/filter.ts`).
 */
export type FilesTypeGroup =
  "documents" | "artifacts" | "images" | "videos" | "uploads" | "workspace"

/** How to look (ADR-0223): the row of lenses above the main area. */
export type FilesLens = "suggested" | "favorites" | "mine" | "ai" | "shared"
