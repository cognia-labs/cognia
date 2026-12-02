// The team files module's `team-files` port (`types/modules/ports/team-files.ts`,
// ADR-0262 S5): the Files sidebar group, the location backend and the
// "Save to team files" dialog, which Files, the conversation Files panel and
// live-shared session files reach through the port, and the composer's team
// file picker (S6).

import { PickTeamFileInputsDialog } from "@/components/team-files/pick-team-file-inputs-dialog"
import { SaveToTeamFilesDialog } from "@/components/team-files/save-to-team-files-dialog"
import { TeamFilesLocation } from "@/components/team-files/team-files-location"
import { TeamFilesPlaces } from "@/components/team-files/team-files-places"
import { TeamRestrictedFolderBanner } from "@/components/team-files/team-restricted-folder-banner"
import { TeamShareAccessDialog } from "@/components/team-files/team-share-access-dialog"
import { isCapacitor } from "@/lib/platform/detect"
import type { TeamFilesPort } from "@/types/modules/ports/team-files"

import { TEAM_FILES_HELD_BACK } from "../files-entries"

export const port: TeamFilesPort = {
  Places: TeamFilesPlaces,
  Location: TeamFilesLocation,
  SaveDialog: SaveToTeamFilesDialog,
  PickInputsDialog: PickTeamFileInputsDialog,
  ShareAccessDialog: TeamShareAccessDialog,
  RestrictedFolderBanner: TeamRestrictedFolderBanner,
  // A phone reads team files only (ADR-0262 S5).
  saveHeldBack: () => (isCapacitor() ? TEAM_FILES_HELD_BACK.phone : null),
}
