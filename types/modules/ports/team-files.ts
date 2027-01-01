// The `team-files` capability port (ADR-0262, ADR-0250 §14): the team
// files a workspace keeps on the collaboration server, as the surfaces that
// show and save them. The team files module provides it
// (`lib/team-files/ports/team-files.ts`).
//
// Files draws the sidebar group and mounts the location through it, the
// conversation Files panel and live-shared session files offer "Save to team
// files" through it, and the composer's `+` menu opens its team file picker
// through it, so none of them imports the module. With no provider (the
// module inactive) there is no team location, no save entry and no picker.

import type { ComponentType, ReactNode } from "react"
import type { FilesLens, FilesSection, FilesTeamSection } from "@/types/files-library/places"
import type { TeamFileRunInput } from "@/types/team-files"

export interface TeamFilesPlacesProps {
  /** The page's current place, so the group can mark the selected workspace. */
  section: FilesSection
  /** Open a team place. */
  select: (section: FilesTeamSection) => void
  /** Drawn in the phone's place sheet: 44px touch targets. */
  touch: boolean
}

export interface TeamFilesLocationProps {
  section: FilesTeamSection
  /** The lens the page shows; the location asks the server for that view. */
  lens: FilesLens
  /** Active toolbar search query, passed from `files-library` across the port. */
  search?: string
  /** Scope of server-side search in Team Files (`workspace` or `org`, F10a). */
  searchScope?: "workspace" | "org"
  /** The item the page shows a preview of, which the location has even past its loaded pages. */
  selectedKey?: string | null
  /**
   * The page body, rendered inside the location's backend
   * (`hooks/files-library/files-backend.tsx`).
   */
  children: ReactNode
}

/** What "Save to team files" uploads: a name and a way to read the bytes. */
export interface SaveToTeamFilesSource {
  /** The file name the target folder gets, before any rename. */
  name: string
  mediaType?: string
  /** Known size, for the dialog and the size ceiling; read lazily otherwise. */
  byteSize?: number
  /**
   * Read the bytes when the save runs. A source that cannot be read rejects
   * with an `Error` whose `cause` is `SAVE_SOURCE_FAILURE` and whose message is
   * already worded for the person; the save shows it as the reason.
   */
  read: (signal: AbortSignal) => Promise<Blob>
}

/** The `cause` of a source's read failure whose message is shown as is. */
export const SAVE_SOURCE_FAILURE = "save-source"

export interface SaveToTeamFilesDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  source: SaveToTeamFilesSource | null
}

export interface PickTeamFileInputsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The picked files' current versions, in pick order. */
  onPick: (inputs: TeamFileRunInput[]) => void
  /** How many may be picked at most; the composer passes what is still free. */
  limit?: number
}

export interface TeamShareAccessTarget {
  workspaceId: string
  resourceKind: "entry" | "folder"
  resourceId: string
  name: string
  path: string
  folderRevision?: number
  restricted?: boolean
}

export interface TeamShareAccessDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  target: TeamShareAccessTarget | null
  onChanged?: () => void
}

export interface TeamRestrictedFolderBannerProps {
  workspaceId: string
  folderId: string
  path: string
}

export interface TeamFilesPort {
  /** The "Team files" group of the Files sidebar: the workspaces, or why there are none. */
  Places: ComponentType<TeamFilesPlacesProps>
  /** Mounts the backend of one team place around the Files page body. */
  Location: ComponentType<TeamFilesLocationProps>
  /** Pick a workspace and folder, then upload `source` there. */
  SaveDialog: ComponentType<SaveToTeamFilesDialogProps>
  /** Pick team files for a message (ADR-0262). */
  PickInputsDialog: ComponentType<PickTeamFileInputsDialogProps>
  /** Manage direct recipient grants, restricted folders, and access requests. */
  ShareAccessDialog?: ComponentType<TeamShareAccessDialogProps>
  /** Inline restricted-folder banner with Request Access workflow. */
  RestrictedFolderBanner?: ComponentType<TeamRestrictedFolderBannerProps>
  /**
   * Why this device cannot save to team files (a phone reads them only), or
   * null when it can. Entry points stay listed and say so.
   */
  saveHeldBack: () => { reason: string; remedy: "desktop" | "none" } | null
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "team-files": TeamFilesPort
  }
}
