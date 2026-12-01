import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { TooltipProvider } from "@/components/ui/tooltip"
import type { GrantedWorkspace } from "@/lib/files/granted-workspace"

import { GrantedWorkspacesPage } from "./granted-workspaces-page"
import type { GrantedWorkspaceFs } from "./granted-workspace-fs"

jest.mock("@/components/editor/light-code-editor", () => ({
  LightCodeEditor: ({ value, onChange }: { value: string; onChange: (next: string) => void }) => (
    <textarea
      data-testid="editor"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}))

const ALPHA: GrantedWorkspace = {
  workspaceId: "ws-a",
  displayName: "Alpha",
  capabilities: ["files.read", "files.write"],
}
const BETA: GrantedWorkspace = {
  workspaceId: "ws-b",
  displayName: "Beta",
  capabilities: ["files.read"],
}

function fakeFs(): GrantedWorkspaceFs {
  return {
    listDir: jest.fn(async (root: string) =>
      root === "cognia-workspace:ws-a"
        ? [{ relPath: "a.md", absolutePath: "/h/a.md", isDir: false, size: 1, mtimeMs: null }]
        : [{ relPath: "b.md", absolutePath: "/h/b.md", isDir: false, size: 1, mtimeMs: null }]
    ),
    readText: jest.fn(async () => ({ content: "x", sha256: "s", size: 1, mtimeMs: null })),
    readBase64: jest.fn(),
    writeChecked: jest.fn(),
    createDir: jest.fn(),
    rename: jest.fn(),
    trash: jest.fn(),
    restore: jest.fn(),
  }
}

function renderPage(load: () => Promise<GrantedWorkspace[] | null>, fs = fakeFs()) {
  const grants = { load, force: true }
  // The app mounts one TooltipProvider for every page (`AppRuntime`).
  return render(
    <TooltipProvider>
      <GrantedWorkspacesPage grants={grants} fs={fs} />
    </TooltipProvider>
  )
}

describe("GrantedWorkspacesPage (ADR-0245)", () => {
  it("explains itself to a device that browses by root", async () => {
    renderPage(jest.fn(async () => null))
    expect(await screen.findByTestId("granted-workspaces-not-restricted")).toBeInTheDocument()
  })

  it("tells a device with no grant yet whom to ask", async () => {
    renderPage(jest.fn(async () => []))
    expect(await screen.findByTestId("granted-workspaces-empty")).toHaveTextContent(
      "Devices → Access → Workspace grants"
    )
  })

  it("says the Host could not be asked and asks again on retry", async () => {
    const load = jest
      .fn<Promise<GrantedWorkspace[] | null>, []>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([ALPHA])
    renderPage(load)
    expect(await screen.findByTestId("granted-workspaces-error")).toHaveTextContent("offline")
    await userEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(await screen.findByTestId("granted-entry-a.md")).toBeInTheDocument()
  })

  it("opens the only workspace directly and lists its grants", async () => {
    renderPage(jest.fn(async () => [ALPHA]))
    expect(await screen.findByTestId("granted-entry-a.md")).toBeInTheDocument()
    expect(screen.getByTestId("granted-workspace-ws-a")).toHaveTextContent("Read")
    expect(screen.getByTestId("granted-workspace-ws-a")).toHaveTextContent("Write")
  })

  it("switches workspaces, but not away from unsaved edits", async () => {
    renderPage(jest.fn(async () => [ALPHA, BETA]))
    expect(await screen.findByTestId("granted-workspaces-choose")).toBeInTheDocument()
    await userEvent.click(screen.getByTestId("granted-workspace-ws-a"))
    await userEvent.click(await screen.findByTestId("granted-entry-open-a.md"))
    await userEvent.type(await screen.findByTestId("editor"), "!")
    await waitFor(() => expect(screen.getByTestId("granted-workspace-ws-b")).toBeDisabled())

    await userEvent.click(screen.getByTestId("granted-file-close"))
    await userEvent.click(await screen.findByTestId("granted-file-discard"))
    await waitFor(() => expect(screen.getByTestId("granted-workspace-ws-b")).toBeEnabled())
    await userEvent.click(screen.getByTestId("granted-workspace-ws-b"))
    expect(await screen.findByTestId("granted-entry-b.md")).toBeInTheDocument()
  })
})
