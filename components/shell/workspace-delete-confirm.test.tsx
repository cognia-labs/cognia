/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import messages from "@/i18n/messages/en.json"
import type { WorkspaceRemovalPreview } from "@/lib/workspace/removal-preview"
import { WorkspaceDeleteConfirm } from "./workspace-delete-confirm"

const mockPreview = jest.fn<Promise<WorkspaceRemovalPreview>, [unknown]>()
jest.mock("@/lib/workspace/removal-preview", () => ({
  previewWorkspaceRemoval: (workspace: unknown) => mockPreview(workspace),
}))
let mockPaired = false
jest.mock("@/lib/workspace/project-writes", () => ({
  useIsPairedWorkspaceClient: () => mockPaired,
}))
let mockApps: { installId: string; displayName: string }[] | null | undefined = []
jest.mock("@/components/artifacts/installed-apps-deletion", () => ({
  InstalledAppsDeletionNotice: ({ installs }: { installs: { displayName: string }[] }) => (
    <p>{installs.map((i) => i.displayName).join(", ")}</p>
  ),
  useInstalledAppsPreview: (query: unknown) => (query ? mockApps : undefined),
}))
jest.mock("@/components/share/revoke-share-links-option", () => ({
  RevokeShareLinksOption: ({
    sessionIds,
    selected,
    onSelectedChange,
  }: {
    sessionIds: string[]
    selected: readonly string[]
    onSelectedChange: (linkIds: string[]) => void
  }) => (
    <label>
      revoke {sessionIds.join("+")}
      <input
        type="checkbox"
        checked={selected.length > 0}
        onChange={(event) => onSelectedChange(event.target.checked ? ["link-1"] : [])}
      />
    </label>
  ),
}))

const step = { taskId: "t1", name: "Nightly", remote: false }
function preview(overrides: Partial<WorkspaceRemovalPreview> = {}): WorkspaceRemovalPreview {
  return {
    projectId: "p1",
    sessionIds: ["s1", "s2"],
    contents: { conversations: 2, artifacts: 0, canvases: 4, knowledgeFiles: 3, issues: 5 },
    schedules: {
      detach: [{ ...step, action: "move" }],
      "delete-data": [{ ...step, action: "pause" }],
    },
    bots: 0,
    held: { bots: 0, conversations: 0 },
    ...overrides,
  }
}

const onRemove = jest.fn()
const onCancel = jest.fn()
function view(props: { id?: string; isArchived?: boolean; busy?: boolean } = {}) {
  const { id = "p1", isArchived, busy = false } = props
  return (
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <WorkspaceDeleteConfirm
        workspace={{ id, isArchived }}
        busy={busy}
        onRemove={onRemove}
        onCancel={onCancel}
      />
    </NextIntlClientProvider>
  )
}
const keep = () => screen.getByTestId("workspace-delete-detach")
const destroy = () => screen.getByTestId("workspace-delete-data")

beforeEach(() => {
  mockPaired = false
  mockApps = []
  mockPreview.mockReset().mockResolvedValue(preview())
  onRemove.mockReset()
  onCancel.mockReset()
})

describe("WorkspaceDeleteConfirm", () => {
  it("says what each choice does, then confirms exactly that", async () => {
    mockApps = [{ installId: "i1", displayName: "Todo" }]
    render(view())
    expect(keep()).toBeDisabled()
    expect(destroy()).toBeDisabled()
    await waitFor(() => expect(keep()).toBeEnabled())

    const contents = screen.getByTestId("workspace-delete-contents")
    expect(contents).toHaveTextContent(
      "Keeping contents: 2 conversations · 4 canvases · 3 knowledge files · 5 issues move to Default."
    )
    expect(contents).toHaveTextContent("can't be restored")
    expect(contents).not.toHaveTextContent("artifact")
    const schedules = screen.getByTestId("workspace-delete-schedules")
    expect(schedules).toHaveTextContent("to Default with them (Nightly)")
    expect(schedules).toHaveTextContent("will be paused (Nightly)")
    expect(screen.getByText("Todo")).toBeInTheDocument()

    await act(async () => fireEvent.click(destroy()))
    expect(onRemove).toHaveBeenLastCalledWith("delete-data", {
      installIds: ["i1"],
      schedules: [{ ...step, action: "pause" }],
    })
    await act(async () => fireEvent.click(keep()))
    expect(onRemove).toHaveBeenLastCalledWith("detach", {
      schedules: [{ ...step, action: "move" }],
    })
  })

  it("lets nothing be confirmed when the preview cannot be read (W07)", async () => {
    mockPreview.mockRejectedValue(new Error("scheduler db closed"))
    render(view())
    expect(await screen.findByRole("alert")).toBeInTheDocument()
    expect(keep()).toBeDisabled()
    expect(destroy()).toBeDisabled()
    fireEvent.click(screen.getByTestId("workspace-delete-cancel"))
    expect(onCancel).toHaveBeenCalled()
  })

  it("waits for the apps, and stops when they cannot be listed", async () => {
    mockApps = undefined
    const { rerender } = render(view())
    await screen.findByTestId("workspace-delete-contents")
    expect(destroy()).toBeDisabled()
    expect(screen.getByRole("status")).toBeInTheDocument()
    mockApps = null
    rerender(view())
    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(destroy()).toBeDisabled()
  })

  it("never shows one workspace's answer for another", async () => {
    const { rerender } = render(view())
    await waitFor(() => expect(keep()).toBeEnabled())
    mockPreview.mockReturnValue(new Promise(() => {}))
    rerender(view({ id: "p2" }))
    expect(keep()).toBeDisabled()
    expect(screen.queryByTestId("workspace-delete-contents")).toBeNull()
  })

  it("names what the archive kept stopped (W04)", async () => {
    mockPreview.mockResolvedValue(
      preview({
        schedules: {
          detach: [{ ...step, action: "move", hold: true }],
          "delete-data": [{ ...step, action: "pause", hold: true }],
        },
        bots: 4,
        held: { bots: 3, conversations: 2 },
      })
    )
    render(view({ isArchived: true }))
    expect(await screen.findByTestId("workspace-delete-held")).toHaveTextContent(
      /\(Nightly\) · 3 bots · auto-replies in 2 conversations/
    )
    expect(screen.getByTestId("workspace-delete-bots")).toHaveTextContent("bots move to Default")
    expect(mockPreview).toHaveBeenCalledWith({ id: "p1", isArchived: true })
  })

  it("offers to revoke the share links that outlive the workspace (S09)", async () => {
    render(view())
    const revoke = await screen.findByLabelText("revoke s1+s2")
    await waitFor(() => expect(destroy()).toBeEnabled())
    fireEvent.click(destroy())
    expect(onRemove.mock.lastCall[1]).not.toHaveProperty("revokeShareLinks")

    // Revoked by the manager once the workspace is gone, so it goes with the rest.
    fireEvent.click(revoke)
    fireEvent.click(destroy())
    expect(onRemove.mock.lastCall[1]).toMatchObject({ revokeShareLinks: ["link-1"] })
  })

  it("does not claim to know a Host's contents on a paired client", async () => {
    mockPaired = true
    render(view())
    await waitFor(() => expect(keep()).toBeEnabled())
    expect(screen.getByTestId("workspace-delete-host-apps")).toHaveTextContent("Host")
    expect(screen.queryByTestId("workspace-delete-contents")).toBeNull()
    // The Host may refuse later, when a link revoked here would be gone for nothing.
    expect(screen.queryByLabelText("revoke s1+s2")).toBeNull()
    expect(screen.getByTestId("workspace-delete-host-apps")).toHaveTextContent("My Shares")
    await act(async () => fireEvent.click(keep()))
    // Its schedules are not on this device: the Host makes its own plan.
    expect(onRemove).toHaveBeenCalledWith("detach", {})
  })

  it("is inert while a removal runs", async () => {
    render(view({ busy: true }))
    await screen.findByTestId("workspace-delete-contents")
    expect(keep()).toBeDisabled()
    expect(destroy()).toBeDisabled()
    expect(screen.getByTestId("workspace-delete-cancel")).toBeDisabled()
  })
})
