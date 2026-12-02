/**
 * @jest-environment jsdom
 */
import { useState } from "react"
import { fireEvent, render, screen } from "@testing-library/react"

import { TeamFilesClient } from "@/lib/team-files/client"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"

import { TeamFolderPicker } from "./team-folder-picker"

const ORG = "org_acme00000000000000000"
const WS = "ws_design"

function setup() {
  const server = new FakeTeamFilesServer({ orgId: ORG, workspaces: [{ id: WS, name: "Design" }] })
  server.seed(WS, "Docs/Old/x.txt", new Uint8Array([1]))
  server.seed(WS, "Docs/plan.txt", new Uint8Array([2]))
  server.seed(WS, "Media/a.png", new Uint8Array([3]))
  server.seed(WS, "top.txt", new Uint8Array([4]))
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  return { server, client }
}

function Harness({ client, onPath }: { client: TeamFilesClient; onPath?: (path: string) => void }) {
  const [path, setPath] = useState("")
  const [created, setCreated] = useState<string[]>([])
  return (
    <TeamFolderPicker
      client={client}
      workspaceId={WS}
      workspaceName="Design"
      path={path}
      onPathChange={(next) => {
        setPath(next)
        onPath?.(next)
      }}
      created={created}
      onCreate={(next) => setCreated((current) => [...current, next])}
    />
  )
}

describe("TeamFolderPicker", () => {
  it("lists the subfolders of the folder in view and walks into one", async () => {
    const { client } = setup()
    render(<Harness client={client} />)
    expect(screen.getByTestId("team-folder-picker-loading")).toBeInTheDocument()
    expect(await screen.findByTestId("team-folder-picker-folder-Docs")).toBeInTheDocument()
    expect(screen.getByTestId("team-folder-picker-folder-Media")).toBeInTheDocument()
    // Files are not folders.
    expect(screen.queryByText("top.txt")).toBeNull()

    fireEvent.click(screen.getByTestId("team-folder-picker-folder-Docs"))
    expect(await screen.findByTestId("team-folder-picker-folder-Docs/Old")).toBeInTheDocument()
    expect(screen.getByTestId("team-folder-picker-crumb-Docs")).toHaveAttribute(
      "aria-current",
      "page"
    )

    fireEvent.click(screen.getByTestId("team-folder-picker-root"))
    expect(await screen.findByTestId("team-folder-picker-folder-Media")).toBeInTheDocument()
  })

  it("says when a folder has no subfolders", async () => {
    const { client } = setup()
    render(<Harness client={client} />)
    fireEvent.click(await screen.findByTestId("team-folder-picker-folder-Media"))
    expect(await screen.findByTestId("team-folder-picker-empty")).toHaveTextContent(
      "No folders here."
    )
  })

  it("words a failed read and reads again on Retry", async () => {
    const { server, client } = setup()
    server.failNext(1, 403)
    render(<Harness client={client} />)
    expect(await screen.findByTestId("team-folder-picker-failed")).toHaveTextContent(
      "Your role in this workspace does not allow that."
    )
    fireEvent.click(screen.getByTestId("team-folder-picker-retry"))
    expect(await screen.findByTestId("team-folder-picker-folder-Docs")).toBeInTheDocument()
  })

  it("makes a new folder, opens it without asking the server and lists it under its parent as new", async () => {
    const { server, client } = setup()
    const onPath = jest.fn()
    render(<Harness client={client} onPath={onPath} />)
    await screen.findByTestId("team-folder-picker-folder-Docs")
    fireEvent.click(screen.getByTestId("team-folder-picker-new"))
    expect(
      screen.getByText("A new folder is kept once you save a file into it.")
    ).toBeInTheDocument()
    fireEvent.change(screen.getByTestId("team-folder-picker-new-name"), {
      target: { value: "Plans" },
    })
    const before = server.requests.length
    fireEvent.click(screen.getByTestId("team-folder-picker-create"))
    expect(onPath).toHaveBeenLastCalledWith("Plans")
    expect(await screen.findByTestId("team-folder-picker-empty")).toBeInTheDocument()
    expect(server.requests.length).toBe(before)

    fireEvent.click(screen.getByTestId("team-folder-picker-root"))
    const made = await screen.findByTestId("team-folder-picker-folder-Plans")
    expect(made).toHaveTextContent("New")
  })

  it("refuses a folder name with a slash and leaves the draft open", async () => {
    const { client } = setup()
    const onPath = jest.fn()
    render(<Harness client={client} onPath={onPath} />)
    await screen.findByTestId("team-folder-picker-folder-Docs")
    fireEvent.click(screen.getByTestId("team-folder-picker-new"))
    fireEvent.change(screen.getByTestId("team-folder-picker-new-name"), {
      target: { value: "a/b" },
    })
    fireEvent.keyDown(screen.getByTestId("team-folder-picker-new-name"), { key: "Enter" })
    expect(screen.getByText("That name cannot be used.")).toBeInTheDocument()
    expect(onPath).not.toHaveBeenCalled()

    fireEvent.keyDown(screen.getByTestId("team-folder-picker-new-name"), { key: "Escape" })
    expect(screen.queryByTestId("team-folder-picker-new-name")).toBeNull()
  })

  it("lists and toggles the folder's files when asked to pick files (S6), with no new folder", async () => {
    const { client } = setup()
    const selected = new Set<string>()
    const onToggle = jest.fn((entry: { id: string }) => selected.add(entry.id))
    function Files() {
      const [path, setPath] = useState("")
      return (
        <TeamFolderPicker
          client={client}
          workspaceId={WS}
          workspaceName="Design"
          path={path}
          onPathChange={setPath}
          files={{ selected, onToggle }}
        />
      )
    }
    const { rerender } = render(<Files />)
    const top = await screen.findByTestId("team-folder-picker-file-top.txt")
    expect(screen.getByTestId("team-folder-picker-folder-Docs")).toBeInTheDocument()
    expect(screen.queryByTestId("team-folder-picker-new")).toBeNull()
    expect(top).toHaveAttribute("aria-pressed", "false")
    fireEvent.click(top)
    expect(onToggle).toHaveBeenCalledWith(expect.objectContaining({ path: "top.txt" }))
    rerender(<Files />)
    expect(screen.getByTestId("team-folder-picker-file-top.txt")).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    fireEvent.click(screen.getByTestId("team-folder-picker-folder-Docs"))
    expect(await screen.findByTestId("team-folder-picker-file-Docs/plan.txt")).toBeInTheDocument()
  })

  it("asks the server for foldersOnly in folder-only mode instead of fetching files (A15)", async () => {
    const { server, client } = setup()
    server.seed(WS, "only-file.txt", new TextEncoder().encode("f"))
    server.seed(WS, "Design/spec.md", new TextEncoder().encode("s"))
    render(
      <TeamFolderPicker
        client={client}
        workspaceId={WS}
        workspaceName="Design"
        path=""
        onPathChange={() => {}}
      />
    )
    expect(await screen.findByTestId("team-folder-picker-folder-Design")).toBeInTheDocument()
    expect(server.requests.some((req) => req.includes("foldersOnly=true"))).toBe(true)
    expect(screen.queryByTestId("team-folder-picker-file-only-file.txt")).toBeNull()
  })
})
