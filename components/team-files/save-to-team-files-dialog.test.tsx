/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"

import { useTeamFilesSession } from "@/hooks/team-files/use-team-files-client"
import { useTeamWorkspaces, type TeamWorkspacesView } from "@/hooks/team-files/use-team-workspaces"
import { filesLocationHref } from "@/lib/files-library/deep-link"
import { isCapacitor } from "@/lib/platform/detect"
import { TeamFilesClient } from "@/lib/team-files/client"
import { TEAM_FILES_SAVE_MAX_BYTES } from "@/lib/team-files/save"
import type { TeamFilesSession, TeamWorkspace } from "@/lib/team-files/session"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"
import type { SaveToTeamFilesSource } from "@/types/modules/ports/team-files"

import { runTeamSave } from "./run-team-save"
import { SaveToTeamFilesDialog, writableTeamWorkspaces } from "./save-to-team-files-dialog"
import { TEAM_FILES_SIGN_IN_HREF } from "./team-files-places"

const mockPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
jest.mock("@/hooks/team-files/use-team-files-client", () => ({ useTeamFilesSession: jest.fn() }))
jest.mock("@/hooks/team-files/use-team-workspaces", () => ({ useTeamWorkspaces: jest.fn() }))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isCapacitor: jest.fn(() => false),
}))
jest.mock("./run-team-save", () => ({ runTeamSave: jest.fn(async () => true) }))

const ORG = "org_acme00000000000000000"
const WS = "ws_design"

const DESIGN: TeamWorkspace = {
  id: WS,
  name: "Design",
  role: "member",
  featureState: "available",
  archived: false,
}
const VIEWER: TeamWorkspace = {
  id: "ws_v",
  name: "Viewers",
  role: "viewer",
  featureState: "available",
  archived: false,
}
const FROZEN: TeamWorkspace = {
  id: "ws_r",
  name: "Frozen",
  role: "maintainer",
  featureState: "read-only",
  archived: false,
}

const retry = jest.fn()
function setup(
  options: {
    view?: TeamWorkspacesView
    session?: TeamFilesSession | null | undefined
    source?: SaveToTeamFilesSource | null
  } = {}
) {
  const server = new FakeTeamFilesServer({ orgId: ORG, workspaces: [{ id: WS, name: "Design" }] })
  server.seed(WS, "Docs/old.txt", new Uint8Array([1]))
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  const session: TeamFilesSession = { client, orgId: ORG, userId: server.userId, scope: "s" }
  jest.mocked(useTeamFilesSession).mockReturnValue("session" in options ? options.session : session)
  jest.mocked(useTeamWorkspaces).mockReturnValue({
    view: options.view ?? { status: "ready", workspaces: [FROZEN, DESIGN, VIEWER] },
    retry,
    refresh: jest.fn(),
  })
  const source =
    "source" in options
      ? options.source
      : { name: "a.txt", byteSize: 5, read: async () => new Blob(["hello"]) }
  const onOpenChange = jest.fn()
  render(<SaveToTeamFilesDialog open onOpenChange={onOpenChange} source={source ?? null} />)
  return { server, client, onOpenChange, source }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(isCapacitor).mockReturnValue(false)
})

describe("writableTeamWorkspaces", () => {
  it("leaves out read-only workspaces and those where the person is a Viewer", () => {
    expect(writableTeamWorkspaces([FROZEN, DESIGN, VIEWER])).toEqual([DESIGN])
  })
})

describe("SaveToTeamFilesDialog", () => {
  it("says to save from the desktop on a phone (rule 7)", () => {
    jest.mocked(isCapacitor).mockReturnValue(true)
    setup()
    expect(screen.getByTestId("team-files-save-phone")).toHaveTextContent(
      "Team files are read-only on a phone. Save from the desktop app."
    )
  })

  it("says how to sign in without a collaboration session", () => {
    const { onOpenChange } = setup({ session: null })
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(mockPush).toHaveBeenCalledWith(TEAM_FILES_SIGN_IN_HREF)
  })

  it("offers Retry after a failed read", () => {
    setup({ view: { status: "error", message: "down" } })
    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(retry).toHaveBeenCalled()
  })

  it("waits while the session or the workspaces load", () => {
    setup({ session: undefined })
    expect(screen.getByTestId("team-files-save-loading")).toBeInTheDocument()
  })

  it("says when no workspace takes saves", () => {
    setup({ view: { status: "ready", workspaces: [VIEWER, FROZEN] } })
    expect(screen.getByTestId("team-files-save-no-workspace")).toBeInTheDocument()
  })

  it("saves a new file into the folder chosen, under the source's name", async () => {
    const { onOpenChange, source } = setup()
    expect(screen.getByTestId("team-files-save-workspace")).toHaveTextContent("Design")
    expect(screen.getByTestId("team-files-save-name")).toHaveValue("a.txt")
    fireEvent.click(await screen.findByTestId("team-folder-picker-folder-Docs"))
    fireEvent.click(screen.getByTestId("team-files-save-confirm"))
    await waitFor(() => expect(runTeamSave).toHaveBeenCalled())
    const input = jest.mocked(runTeamSave).mock.calls[0]![0]
    expect(input).toMatchObject({
      workspaceId: WS,
      workspaceName: "Design",
      path: "Docs/a.txt",
      choice: "new-file",
      source,
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    input.open()
    expect(mockPush).toHaveBeenCalledWith(
      filesLocationHref({ section: { kind: "team", workspaceId: WS, path: "Docs" } })
    )
  })

  it("asks first when the path holds a file: a new version of it", async () => {
    setup()
    fireEvent.click(await screen.findByTestId("team-folder-picker-folder-Docs"))
    fireEvent.change(screen.getByTestId("team-files-save-name"), { target: { value: "old.txt" } })
    fireEvent.click(screen.getByTestId("team-files-save-confirm"))
    expect(await screen.findByTestId("team-files-save-conflict")).toHaveTextContent(
      "old.txt is already there"
    )
    expect(runTeamSave).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("team-files-save-new-version"))
    await waitFor(() => expect(runTeamSave).toHaveBeenCalled())
    expect(jest.mocked(runTeamSave).mock.calls[0]![0]).toMatchObject({
      path: "Docs/old.txt",
      choice: "new-version",
    })
  })

  it("asks first when the path holds a file: keep both under a numbered name", async () => {
    setup()
    fireEvent.click(await screen.findByTestId("team-folder-picker-folder-Docs"))
    fireEvent.change(screen.getByTestId("team-files-save-name"), { target: { value: "old.txt" } })
    fireEvent.click(screen.getByTestId("team-files-save-confirm"))
    fireEvent.click(await screen.findByTestId("team-files-save-keep-both"))
    await waitFor(() => expect(runTeamSave).toHaveBeenCalled())
    expect(jest.mocked(runTeamSave).mock.calls[0]![0]).toMatchObject({
      path: "Docs/old (1).txt",
      choice: "new-file",
    })
  })

  it("goes back from the question to the form", async () => {
    setup()
    fireEvent.click(await screen.findByTestId("team-folder-picker-folder-Docs"))
    fireEvent.change(screen.getByTestId("team-files-save-name"), { target: { value: "old.txt" } })
    fireEvent.click(screen.getByTestId("team-files-save-confirm"))
    fireEvent.click(await screen.findByRole("button", { name: "Back" }))
    expect(screen.getByTestId("team-files-save-name")).toHaveValue("old.txt")
  })

  it("refuses a name with a slash", async () => {
    setup()
    await screen.findByTestId("team-folder-picker-folder-Docs")
    fireEvent.change(screen.getByTestId("team-files-save-name"), { target: { value: "a/b" } })
    fireEvent.click(screen.getByTestId("team-files-save-confirm"))
    expect(toast.error).toHaveBeenCalledWith(
      "That name cannot be used. Avoid slashes and keep it under 255 bytes."
    )
    expect(runTeamSave).not.toHaveBeenCalled()
  })

  it("points a file above the in-memory ceiling at the command line", () => {
    setup({
      source: {
        name: "big.bin",
        byteSize: TEAM_FILES_SAVE_MAX_BYTES + 1,
        read: async () => new Blob(),
      },
    })
    expect(screen.getByTestId("team-files-save-too-large")).toHaveTextContent(
      "cognia-agent files download"
    )
    expect(screen.getByTestId("team-files-save-confirm")).toBeDisabled()
  })
})
