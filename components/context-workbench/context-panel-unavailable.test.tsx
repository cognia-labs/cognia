/** @jest-environment jsdom */
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react"

import { onWorkspaceDialogRequest } from "@/lib/workspace/workspace-dialog-request"
import type {
  ContextPanelRecovery,
  ContextPanelUnavailability,
} from "@/lib/context-workbench/panel-availability"
import { useSessionStore } from "@/stores/chat/session-store"
import { useUIStore } from "@/stores/ui/ui-store"
import {
  ContextPanelUnavailable,
  contextPanelRecoveryLabelKey,
  useContextPanelRecovery,
} from "./context-panel-unavailable"

const mockPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))

const mockMove = jest.fn()
let mockCanMove = true
jest.mock("@/hooks/workspace/use-move-session-workspace", () => ({
  useSessionWorkspaceMoveMenu: (session: { projectId?: string }) => ({
    workspaceTargets: [
      { id: "w1", name: "Alpha" },
      { id: "w2", name: "Beta" },
    ],
    canMoveWorkspace: mockCanMove,
    movingWorkspace: false,
    onMoveWorkspace: (id: string) => mockMove(session, id),
  }),
}))

// Strings resolve against the generated English bundle (the global next-intl
// mock in `jest.setup.ts`).
function renderBody(unavailability: ContextPanelUnavailability) {
  return render(<ContextPanelUnavailable unavailability={unavailability} />)
}

const pair: ContextPanelRecovery = {
  kind: "connect-host",
  intent: "pair",
  destination: { kind: "route", href: "/pair?mode=add" },
}

beforeEach(() => {
  mockPush.mockReset()
  mockMove.mockReset()
  mockCanMove = true
  useSessionStore.setState({ sessions: [] })
})

describe("ContextPanelUnavailable", () => {
  it("says why and offers the Host pairing route", () => {
    renderBody({ reason: "host-not-paired", recovery: pair })
    expect(screen.getByTestId("context-panel-unavailable")).toHaveAttribute(
      "data-reason",
      "host-not-paired"
    )
    expect(screen.getByText("No Host connected")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Connect a Host" }))
    expect(mockPush).toHaveBeenCalledWith("/pair?mode=add")
  })

  it("names a reconnect for an offline Host", () => {
    renderBody({
      reason: "host-offline",
      recovery: {
        kind: "connect-host",
        intent: "reconnect",
        destination: { kind: "route", href: "/pair?mode=recover&state=offline" },
      },
    })
    fireEvent.click(screen.getByRole("button", { name: "Reconnect to Host" }))
    expect(mockPush).toHaveBeenCalledWith("/pair?mode=recover&state=offline")
  })

  it("opens the workspace manager on the conversation's workspace", () => {
    const seen: unknown[] = []
    const stop = onWorkspaceDialogRequest((detail) => seen.push(detail))
    renderBody({
      reason: "no-project-root",
      recovery: { kind: "configure-project", projectId: "p1" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Configure project" }))
    stop()
    expect(seen).toEqual([{ kind: "manage", workspaceId: "p1" }])
  })

  it("offers the conversation list's own move menu for a conversation in no workspace", async () => {
    useSessionStore.setState({
      sessions: [{ id: "s1", title: "Chat" } as never],
    })
    renderBody({ reason: "no-project", recovery: { kind: "link-project", sessionId: "s1" } })
    const trigger = screen.getByRole("button", { name: "Move to workspace" })
    await act(async () => {
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false })
    })
    fireEvent.click(await screen.findByTestId("context-panel-recovery-workspace-w2"))
    expect(mockMove).toHaveBeenCalledWith(expect.objectContaining({ id: "s1" }), "w2")
  })

  it("offers no move where there is nowhere to move, or no conversation row yet", () => {
    mockCanMove = false
    useSessionStore.setState({ sessions: [{ id: "s1" } as never] })
    const { unmount } = renderBody({
      reason: "no-project",
      recovery: { kind: "link-project", sessionId: "s1" },
    })
    expect(screen.queryByTestId("context-panel-recovery")).toBeNull()
    unmount()

    mockCanMove = true
    renderBody({ reason: "no-project", recovery: { kind: "link-project", sessionId: "missing" } })
    expect(screen.queryByTestId("context-panel-recovery")).toBeNull()
  })

  it("shows only the reason when nothing clears it here", () => {
    renderBody({ reason: "no-session" })
    expect(screen.getByText("No conversation selected")).toBeInTheDocument()
    expect(screen.queryByRole("button")).toBeNull()
  })
})

describe("useContextPanelRecovery", () => {
  it("opens the desktop's connectivity settings where the destination is local", () => {
    const requestOpenSettings = jest.fn()
    useUIStore.setState({ requestOpenSettings })
    const { result } = renderHook(() => useContextPanelRecovery())
    result.current({
      kind: "connect-host",
      intent: "pair",
      destination: { kind: "local-settings" },
    })
    expect(requestOpenSettings).toHaveBeenCalledWith("connectivity")
    expect(mockPush).not.toHaveBeenCalled()
  })
})

describe("contextPanelRecoveryLabelKey", () => {
  it("names every recovery", () => {
    expect(contextPanelRecoveryLabelKey(pair)).toBe("pair")
    expect(
      contextPanelRecoveryLabelKey({
        kind: "connect-host",
        intent: "reconnect",
        destination: { kind: "local-settings" },
      })
    ).toBe("reconnect")
    expect(contextPanelRecoveryLabelKey({ kind: "configure-project", projectId: "p" })).toBe(
      "configureProject"
    )
    expect(contextPanelRecoveryLabelKey({ kind: "link-project", sessionId: "s" })).toBe(
      "linkProject"
    )
  })
})
