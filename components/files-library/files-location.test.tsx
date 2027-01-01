/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"

import { usePort } from "@/hooks/modules/use-port"
import { useFilesLibraryStore } from "@/stores/files-library"
import type { TeamFilesPort } from "@/types/modules/ports/team-files"

import { FilesLocation } from "./files-location"

jest.mock("sonner", () => ({ toast: { info: jest.fn() } }))
jest.mock("@/hooks/modules/use-port", () => ({ usePort: jest.fn() }))

const team = { kind: "team" as const, workspaceId: "ws_a", path: "Docs" }

function teamPort(): TeamFilesPort {
  return {
    Places: () => null,
    Location: ({ section, lens, selectedKey, children }) => (
      <div
        data-testid="team-location"
        data-workspace={section.kind === "team" ? section.workspaceId : ""}
        data-lens={lens}
        data-selected={selectedKey}
      >
        {children}
      </div>
    ),
    SaveDialog: () => null,
    PickInputsDialog: () => null,
    saveHeldBack: () => null,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  useFilesLibraryStore.setState({ section: { kind: "all" }, lens: "suggested" })
})

describe("FilesLocation", () => {
  it("draws the page's own library body outside a team place", () => {
    jest.mocked(usePort).mockReturnValue(teamPort())
    render(
      <FilesLocation>
        <p>body</p>
      </FilesLocation>
    )
    expect(screen.getByText("body")).toBeInTheDocument()
    expect(screen.queryByTestId("team-location")).toBeNull()
  })

  it("wraps the body in the team module's location for a team place", () => {
    jest.mocked(usePort).mockReturnValue(teamPort())
    useFilesLibraryStore.setState({ section: team, lens: "mine", selectedKey: "team:ws_a:tfe_1" })
    render(
      <FilesLocation>
        <p>body</p>
      </FilesLocation>
    )
    const location = screen.getByTestId("team-location")
    expect(location).toHaveAttribute("data-workspace", "ws_a")
    expect(location).toHaveAttribute("data-lens", "mine")
    expect(location).toHaveAttribute("data-selected", "team:ws_a:tfe_1")
    expect(location).toHaveTextContent("body")
  })

  it("waits on a skeleton while the port loads", () => {
    jest.mocked(usePort).mockReturnValue(undefined)
    useFilesLibraryStore.setState({ section: team })
    render(
      <FilesLocation>
        <p>body</p>
      </FilesLocation>
    )
    expect(screen.getByTestId("files-location-loading")).toBeInTheDocument()
    expect(screen.queryByText("body")).toBeNull()
  })

  it("goes back to All and says why when nothing provides team files", async () => {
    jest.mocked(usePort).mockReturnValue(null)
    useFilesLibraryStore.setState({ section: team })
    render(
      <FilesLocation>
        <p>body</p>
      </FilesLocation>
    )
    await waitFor(() => expect(useFilesLibraryStore.getState().section).toEqual({ kind: "all" }))
    expect(toast.info).toHaveBeenCalledWith(
      "Team files are not available here, so Files went back to All."
    )
  })
})
