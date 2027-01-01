// The `team-files-queries` capability port (ADR-0262, ADR-0250 §14): a
// workspace's team files for a module that only reads them. The team files
// module provides it (`lib/team-files/ports/queries.ts`).
//
// It is apart from the `team-files` port, which loads the surfaces that show
// and save team files: this one draws nothing and runs in any host. Changes
// keep their own commands. With no provider (the module inactive) there are no
// team files to read.

import type { TeamFileVersion, TeamFileView } from "@/types/team-files"

/** A file or folder as another module reads it, live or in the Trash. */
export type TeamFilesItem = {
  workspaceId: string
  name: string
  path: string
  /** When it went to the Trash; absent while it is live. */
  trashedAt?: number
} & (
  | {
      kind: "entry"
      id: string
      revision: number
      version: Pick<TeamFileVersion, "id" | "byteLength" | "sha256" | "mediaType">
    }
  // An older server lists folders without their ids and revisions.
  | { kind: "folder"; id?: string; revision?: number; restricted: boolean }
)

export interface TeamFilesItemRef {
  workspaceId: string
  kind: TeamFilesItem["kind"]
  id: string
  signal?: AbortSignal
}

/**
 * Team files read from outside the Files page, as the signed-in person. A
 * refused or failed read rejects with a `FilesBackendError` whose `code` has
 * wording under `files.errors`. Nothing here changes anything.
 */
export interface TeamFilesQueries {
  /** One page of a folder (the workspace's root without `path`), or of everything below it. */
  list: (input: {
    workspaceId: string
    path?: string
    view?: TeamFileView
    recursive?: boolean
    foldersOnly?: boolean
    cursor?: string
    limit?: number
    signal?: AbortSignal
  }) => Promise<{
    items: TeamFilesItem[]
    nextCursor?: string
    /** Where the workspace's files stood, for `subscribe`'s `since`. */
    position: string
  }>
  /** One file or folder wherever it is now; null when it is gone, or not this person's to see. */
  get: (ref: TeamFilesItemRef) => Promise<TeamFilesItem | null>
  /** What this person may do with it now; null when they may not see it. */
  allowedActions: (ref: TeamFilesItemRef) => Promise<{
    /** Upload a version, rename, move, delete. */
    change: boolean
    deleteForever: boolean
    /** Give somebody access to it. */
    share: boolean
    /** Take anybody's access to it away, and restrict it. */
    manage: boolean
  } | null>
  /**
   * Hear of changes to the workspace's files, or to this person's access to
   * them, after `since`, which may be from an earlier run of the app; from now
   * on without it. `changed` carries the position to go on from. Returns how to
   * stop.
   */
  subscribe: (
    input: { workspaceId: string; since?: string },
    listener: { changed: (position: string) => void; failed?: (code: string) => void }
  ) => () => void
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "team-files-queries": TeamFilesQueries
  }
}
