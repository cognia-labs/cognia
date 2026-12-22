/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"

import { useTeamWorkspaces, type TeamWorkspacesView } from "@/hooks/team-files/use-team-workspaces"

import { TEAM_FILES_SIGN_IN_HREF, TeamFilesPlaces } from "./team-files-places"

const mockPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock("@/hooks/team-files/use-team-workspaces", () => ({ useTeamWorkspaces: jest.fn() }))

jest.mock("./team-access-requests-dialog", () => ({
  TeamAccessRequestsDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="requests-dialog" /> : null,
}))

const retry = jest.fn()
function showing(view: TeamWorkspacesView) {
  jest.mocked(useTeamWorkspaces).mockReturnValue({ view, retry, refresh: jest.fn() })
}

const WORKSPACES: TeamWorkspacesView = {
  status: "ready",
  workspaces: [
    { id: "ws_design", name: "Design", role: "member", featureState: "available", archived: false },
    { id: "ws_ops", name: "Ops", role: "viewer", featureState: "read-only", archived: false },
  ],
}

beforeEach(() => {
  mockPush.mockClear()
  retry.mockClear()
})

describe("TeamFilesPlaces", () => {
  it("shows a skeleton while the workspaces load", () => {
    showing({ status: "loading" })
    render(<TeamFilesPlaces section={{ kind: "all" }} select={jest.fn()} touch={false} />)
    expect(screen.getByText("Team files")).toBeInTheDocument()
    expect(screen.getByLabelText("Loading team files")).toBeInTheDocument()
  })

  it("says how to sign in without a collaboration session, instead of hiding", () => {
    showing({ status: "signed-out" })
    render(<TeamFilesPlaces section={{ kind: "all" }} select={jest.fn()} touch={false} />)
    expect(screen.getByText(/Sign in to your organization/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("team-files-places-sign-in"))
    expect(mockPush).toHaveBeenCalledWith(TEAM_FILES_SIGN_IN_HREF)
  })

  it("offers Retry after a failed read", () => {
    showing({ status: "error", message: "down" })
    render(<TeamFilesPlaces section={{ kind: "all" }} select={jest.fn()} touch={false} />)
    expect(screen.getByText("Could not load team files.")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(retry).toHaveBeenCalled()
  })

  it("says when no workspace has team files on", () => {
    showing({ status: "ready", workspaces: [] })
    render(<TeamFilesPlaces section={{ kind: "all" }} select={jest.fn()} touch={false} />)
    expect(screen.getByTestId("team-files-places-empty")).toHaveTextContent(
      "No workspace has team files on."
    )
  })

  it("lists one place per workspace, labels read-only ones and opens a workspace's root", () => {
    showing(WORKSPACES)
    const select = jest.fn()
    render(<TeamFilesPlaces section={{ kind: "all" }} select={select} touch={false} />)
    expect(screen.getByTestId("team-files-place-ws_design")).toHaveTextContent("Design")
    expect(screen.getByTestId("team-files-place-ws_ops")).toHaveTextContent("Read-only")
    // The Trash shows only under the selected workspace.
    expect(screen.queryByTestId("team-files-place-trash-ws_design")).toBeNull()
    fireEvent.click(screen.getByTestId("team-files-place-ws_design"))
    expect(select).toHaveBeenCalledWith({ kind: "team", workspaceId: "ws_design", path: "" })
  })

  it("opens the access requests of every workspace, only where there is one (G03)", () => {
    showing({ status: "ready", workspaces: [] })
    const { unmount } = render(
      <TeamFilesPlaces section={{ kind: "all" }} select={jest.fn()} touch={false} />
    )
    expect(screen.queryByTestId("team-files-place-requests")).toBeNull()
    unmount()

    showing(WORKSPACES)
    const select = jest.fn()
    render(<TeamFilesPlaces section={{ kind: "all" }} select={select} touch={false} />)
    expect(screen.queryByTestId("requests-dialog")).toBeNull()
    fireEvent.click(screen.getByTestId("team-files-place-requests"))
    expect(screen.getByTestId("requests-dialog")).toBeInTheDocument()
    expect(select).not.toHaveBeenCalled()
  })

  it("marks the place in view and shows its Trash", () => {
    showing(WORKSPACES)
    const select = jest.fn()
    const { rerender } = render(
      <TeamFilesPlaces
        section={{ kind: "team", workspaceId: "ws_design", path: "Docs" }}
        select={select}
        touch={false}
      />
    )
    expect(screen.getByTestId("team-files-place-ws_design")).toHaveAttribute("aria-current", "page")
    const trash = screen.getByTestId("team-files-place-trash-ws_design")
    expect(trash).not.toHaveAttribute("aria-current")
    fireEvent.click(trash)
    expect(select).toHaveBeenCalledWith({
      kind: "team",
      workspaceId: "ws_design",
      path: "",
      trash: true,
    })

    rerender(
      <TeamFilesPlaces
        section={{ kind: "team", workspaceId: "ws_design", path: "", trash: true }}
        select={select}
        touch={false}
      />
    )
    expect(screen.getByTestId("team-files-place-trash-ws_design")).toHaveAttribute(
      "aria-current",
      "page"
    )
    expect(screen.getByTestId("team-files-place-ws_design")).not.toHaveAttribute("aria-current")
  })

  it("uses touch-sized rows on a phone", () => {
    showing(WORKSPACES)
    render(<TeamFilesPlaces section={{ kind: "all" }} select={jest.fn()} touch />)
    expect(screen.getByTestId("team-files-place-ws_design").className).toContain("h-11")
  })
})
