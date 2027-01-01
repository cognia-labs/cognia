/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

import { useFilesOps, type FilesBackend } from "@/hooks/files-library/files-backend"
import { useTeamFilesBackend } from "@/hooks/team-files/use-team-files-backend"

import { TeamFilesLocation } from "./team-files-location"

jest.mock("@/hooks/team-files/use-team-files-backend", () => ({ useTeamFilesBackend: jest.fn() }))

function Probe() {
  return <span data-testid="mode">{useFilesOps().mode}</span>
}

describe("TeamFilesLocation", () => {
  it("hands the place's team backend to the page body under it", () => {
    const backend = {
      source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
      ops: { mode: "team" },
    } as unknown as FilesBackend
    jest.mocked(useTeamFilesBackend).mockReturnValue(backend)
    const section = { kind: "team" as const, workspaceId: "ws_a", path: "Docs" }
    render(
      <TeamFilesLocation section={section} lens="mine">
        <Probe />
      </TeamFilesLocation>
    )
    expect(screen.getByTestId("mode")).toHaveTextContent("team")
    expect(useTeamFilesBackend).toHaveBeenCalledWith(section, "mine", {})
  })

  it("forwards the search query, its scope and the chosen item to useTeamFilesBackend across the port", () => {
    const backend = {
      source: { entries: [], imagesTruncated: false, loadMoreImages: () => {}, folders: [] },
      ops: { mode: "team" },
    } as unknown as FilesBackend
    jest.mocked(useTeamFilesBackend).mockReturnValue(backend)
    const section = { kind: "team" as const, workspaceId: "ws_a", path: "" }
    render(
      <TeamFilesLocation
        section={section}
        lens="suggested"
        search="budget"
        searchScope="org"
        selectedKey="team:ws_a:tfe_1"
      >
        <Probe />
      </TeamFilesLocation>
    )
    expect(useTeamFilesBackend).toHaveBeenCalledWith(section, "suggested", {
      search: "budget",
      searchScope: "org",
      selectedKey: "team:ws_a:tfe_1",
    })
  })
})
