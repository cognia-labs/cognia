/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { toast } from "sonner"

import { useTeamFilesSession } from "@/hooks/team-files/use-team-files-client"
import { useTeamWorkspaces, type TeamWorkspacesView } from "@/hooks/team-files/use-team-workspaces"
import { TeamFilesClient } from "@/lib/team-files/client"
import type { TeamFilesSession, TeamWorkspace } from "@/lib/team-files/session"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import { PickTeamFileInputsDialog, teamFileRunInputFor } from "./pick-team-file-inputs-dialog"
import { TEAM_FILES_SIGN_IN_HREF } from "./team-files-places"

const mockPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("@/hooks/team-files/use-team-files-client", () => ({ useTeamFilesSession: jest.fn() }))
jest.mock("@/hooks/team-files/use-team-workspaces", () => ({ useTeamWorkspaces: jest.fn() }))

const ORG = "org_acme00000000000000000"
const DESIGN: TeamWorkspace = {
  id: "ws_design",
  name: "Design",
  role: "member",
  featureState: "available",
  archived: false,
}
// Reading is enough: a Viewer's workspace is offered too.
const VIEWERS: TeamWorkspace = {
  id: "ws_v",
  name: "Viewers",
  role: "viewer",
  featureState: "read-only",
  archived: false,
}

function setup(
  options: { view?: TeamWorkspacesView; session?: TeamFilesSession | null; limit?: number } = {}
) {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [
      { id: DESIGN.id, name: "Design" },
      { id: VIEWERS.id, name: "Viewers" },
    ],
  })
  const top = server.seed(DESIGN.id, "brief.md", new TextEncoder().encode("brief"), "text/markdown")
  const nested = server.seed(DESIGN.id, "Docs/plan.txt", new TextEncoder().encode("plan"))
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  const session: TeamFilesSession = { client, orgId: ORG, userId: server.userId, scope: "s" }
  jest.mocked(useTeamFilesSession).mockReturnValue("session" in options ? options.session : session)
  jest.mocked(useTeamWorkspaces).mockReturnValue({
    view: options.view ?? { status: "ready", workspaces: [DESIGN, VIEWERS] },
    retry: jest.fn(),
    refresh: jest.fn(),
  })
  const onPick = jest.fn()
  const onOpenChange = jest.fn()
  render(
    <PickTeamFileInputsDialog
      open
      onOpenChange={onOpenChange}
      onPick={onPick}
      {...(options.limit !== undefined ? { limit: options.limit } : {})}
    />
  )
  return { onPick, onOpenChange, top, nested }
}

beforeEach(() => jest.clearAllMocks())

describe("teamFileRunInputFor", () => {
  it("takes the file's current version", () => {
    const { top } = setup()
    expect(teamFileRunInputFor(DESIGN, top)).toEqual({
      workspaceId: DESIGN.id,
      workspaceName: "Design",
      entryId: top.id,
      versionId: top.currentVersion.id,
      path: "brief.md",
      byteLength: 5,
      sha256: top.currentVersion.sha256,
      mediaType: "text/markdown",
    })
  })
})

describe("PickTeamFileInputsDialog", () => {
  it("picks files across folders and adds them in pick order", async () => {
    const { onPick, onOpenChange, top, nested } = setup()
    fireEvent.click(await screen.findByTestId("team-folder-picker-file-brief.md"))
    fireEvent.click(screen.getByTestId("team-folder-picker-folder-Docs"))
    fireEvent.click(await screen.findByTestId("team-folder-picker-file-Docs/plan.txt"))
    expect(screen.getByTestId("team-files-inputs-count")).toHaveTextContent("2 files picked")
    fireEvent.click(screen.getByTestId("team-files-inputs-confirm"))
    expect(onPick).toHaveBeenCalledWith([
      teamFileRunInputFor(DESIGN, top),
      teamFileRunInputFor(DESIGN, nested),
    ])
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("adds nothing until a file is picked, and unpicks on a second click", async () => {
    const { onPick } = setup()
    const confirm = screen.getByTestId("team-files-inputs-confirm")
    expect(confirm).toBeDisabled()
    const file = await screen.findByTestId("team-folder-picker-file-brief.md")
    fireEvent.click(file)
    fireEvent.click(file)
    expect(confirm).toBeDisabled()
    expect(onPick).not.toHaveBeenCalled()
  })

  it("refuses a pick beyond the room the composer has left", async () => {
    const { onPick } = setup({ limit: 1 })
    fireEvent.click(await screen.findByTestId("team-folder-picker-file-brief.md"))
    fireEvent.click(screen.getByTestId("team-folder-picker-folder-Docs"))
    fireEvent.click(await screen.findByTestId("team-folder-picker-file-Docs/plan.txt"))
    expect(toast.error).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTestId("team-files-inputs-confirm"))
    expect(onPick.mock.calls[0]![0]).toHaveLength(1)
  })

  it("says how to sign in without a collaboration session", () => {
    setup({ session: null, view: { status: "signed-out" } })
    fireEvent.click(screen.getByText("Sign in"))
    expect(mockPush).toHaveBeenCalledWith(TEAM_FILES_SIGN_IN_HREF)
  })

  it("says when no workspace has team files on", () => {
    setup({ view: { status: "ready", workspaces: [] } })
    expect(screen.getByTestId("team-files-inputs-no-workspace")).toHaveTextContent(
      "No workspace has team files on."
    )
  })
})
