/** @jest-environment jsdom */
import { PickTeamFileInputsDialog } from "@/components/team-files/pick-team-file-inputs-dialog"
import { SaveToTeamFilesDialog } from "@/components/team-files/save-to-team-files-dialog"
import { TeamFilesLocation } from "@/components/team-files/team-files-location"
import { TeamFilesPlaces } from "@/components/team-files/team-files-places"

import { isCapacitor } from "@/lib/platform/detect"

import { TEAM_FILES_HELD_BACK } from "../files-entries"
import { port } from "./team-files"

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isCapacitor: jest.fn(() => false),
}))

describe("team-files port", () => {
  afterEach(() => {
    jest.mocked(isCapacitor).mockReturnValue(false)
  })

  it("provides the sidebar group, the location, the save dialog and the input picker", () => {
    expect(port.Places).toBe(TeamFilesPlaces)
    expect(port.Location).toBe(TeamFilesLocation)
    expect(port.SaveDialog).toBe(SaveToTeamFilesDialog)
    expect(port.PickInputsDialog).toBe(PickTeamFileInputsDialog)
  })

  it("lets the desktop save and holds saving back on a phone (rule 7)", () => {
    expect(port.saveHeldBack()).toBeNull()
    jest.mocked(isCapacitor).mockReturnValue(true)
    expect(port.saveHeldBack()).toBe(TEAM_FILES_HELD_BACK.phone)
  })
})
