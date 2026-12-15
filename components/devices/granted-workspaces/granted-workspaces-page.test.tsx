import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { TooltipProvider } from "@/components/ui/tooltip"
import {
  setActiveRuntimeTargetContext,
  clearActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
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
  it("ignores an old account's delayed history response even if the new account has the same grant id", async () => {
    const load = jest.fn().mockResolvedValue([{ ...ALPHA, capabilities: ["sessions.read"] }])
    let finish!: (value: unknown) => void
    const readHistory = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      .mockResolvedValue({ items: [{ id: "current", at: 1, text: "Current history" }] })
    setActiveRuntimeTargetContext("first-account", "same-host")
    const page = render(
      <TooltipProvider>
        <GrantedWorkspacesPage grants={{ load, force: true }} readHistory={readHistory} />
      </TooltipProvider>
    )
    try {
      await waitFor(() => expect(readHistory).toHaveBeenCalledTimes(1))
      act(() => setActiveRuntimeTargetContext("second-account", "same-host"))
      expect(await screen.findByText("Current history")).toBeVisible()
      await act(async () => finish({ items: [{ id: "previous", at: 1, text: "Old history" }] }))
      expect(screen.queryByText("Old history")).toBeNull()
      expect(screen.getByText("Current history")).toBeVisible()
    } finally {
      page.unmount()
      clearActiveRuntimeTargetContext()
    }
  })
  it("opens a history-only grant without a file request, then clears it on revocation", async () => {
    const fs = fakeFs()
    const readHistory = jest
      .fn()
      .mockResolvedValueOnce({ items: [{ id: "s", at: 1, text: "Session A" }] })
      .mockResolvedValueOnce({ items: [{ id: "m", at: 2, role: "user", text: "Read only" }] })
    const load = jest
      .fn()
      .mockResolvedValueOnce([{ ...ALPHA, capabilities: ["sessions.read"] }])
      .mockResolvedValue([])
    render(
      <TooltipProvider>
        <GrantedWorkspacesPage grants={{ load, force: true }} fs={fs} readHistory={readHistory} />
      </TooltipProvider>
    )
    await userEvent.click(await screen.findByRole("button", { name: /Session A/ }))
    expect(await screen.findByText("Read only")).toBeVisible()
    expect(fs.listDir).not.toHaveBeenCalled()
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(readHistory).toHaveBeenLastCalledWith("ws-a", "s", undefined)
    await userEvent.click(screen.getByTestId("granted-workspaces-refresh"))
    expect(await screen.findByTestId("granted-workspaces-empty")).toBeVisible()
    expect(screen.queryByText("Read only")).toBeNull()
  })

  it("keeps a dirty file open and removes the history tab after an independent revoke", async () => {
    const fs = fakeFs()
    const load = jest
      .fn()
      .mockResolvedValueOnce([{ ...ALPHA, capabilities: [...ALPHA.capabilities, "sessions.read"] }])
      .mockResolvedValue([ALPHA])
    const readHistory = jest
      .fn()
      .mockResolvedValue({ items: [{ id: "s", at: 1, text: "Session A" }] })
    render(
      <TooltipProvider>
        <GrantedWorkspacesPage grants={{ load, force: true }} fs={fs} readHistory={readHistory} />
      </TooltipProvider>
    )
    await userEvent.click(await screen.findByTestId("granted-entry-open-a.md"))
    await userEvent.type(await screen.findByTestId("editor"), "!")
    const tab = screen.getByRole("button", { name: "Conversation history" })
    expect(tab).toBeDisabled()
    await userEvent.click(screen.getByTestId("granted-file-close"))
    await userEvent.click(await screen.findByTestId("granted-file-discard"))
    await userEvent.click(tab)
    expect(await screen.findByText("Session A")).toBeVisible()
    window.dispatchEvent(new Event("focus"))
    await waitFor(() => expect(screen.queryByText("Session A")).toBeNull())
    expect(await screen.findByTestId("granted-entry-a.md")).toBeVisible()
  })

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

  it("retains the open draft across a failed refresh and a second grant", async () => {
    const fs = fakeFs()
    const load = jest
      .fn()
      .mockResolvedValueOnce([ALPHA])
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([ALPHA, BETA])
    renderPage(load, fs)
    await userEvent.click(await screen.findByTestId("granted-entry-open-a.md"))
    await userEvent.type(await screen.findByTestId("editor"), "!")
    await userEvent.click(screen.getByTestId("granted-workspaces-refresh"))
    expect(await screen.findByTestId("granted-workspaces-error")).toHaveTextContent("offline")
    expect(screen.getByTestId("editor")).toHaveValue("x!")
    await userEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(await screen.findByTestId("granted-workspace-ws-b")).toBeDisabled()
    expect(screen.getByTestId("editor")).toHaveValue("x!")
    expect(fs.readText).toHaveBeenCalledTimes(1)
    expect(fs.writeChecked).not.toHaveBeenCalled()
    await userEvent.click(screen.getByTestId("granted-file-close"))
    await userEvent.click(await screen.findByTestId("granted-file-discard"))
    await waitFor(() => expect(screen.getByTestId("granted-workspace-ws-b")).toBeEnabled())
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
