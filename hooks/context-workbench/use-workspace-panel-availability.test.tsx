/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { onWorkspaceDialogRequest } from "@/lib/workspace/workspace-dialog-request"
import type { RuntimeSnapshot } from "@/lib/runtime/operation-availability"
import { useProjectStore } from "@/stores/project/project-store"
import type { MovableSession } from "@/hooks/workspace/use-move-session-workspace"
import { useWorkspacePanelAvailability } from "./use-workspace-panel-availability"

let mockBackend = true
let mockSnapshot: RuntimeSnapshot = {
  target: null,
  vaultState: "unlocked",
  connectionState: "online",
}
let mockPlatform = "tauri"
let mockCanMove = true

jest.mock("@/lib/files/workspace-backend", () => ({
  hasWorkspaceFsBackend: () => mockBackend,
}))
jest.mock("@/hooks/use-runtime-snapshot", () => ({ useRuntimeSnapshot: () => mockSnapshot }))
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => mockPlatform }))
jest.mock("@/hooks/workspace/use-move-session-workspace", () => ({
  useSessionWorkspaceMoveMenu: () => ({
    workspaceTargets: [],
    canMoveWorkspace: mockCanMove,
    movingWorkspace: false,
    onMoveWorkspace: () => undefined,
  }),
}))

const inProject: MovableSession = { id: "s1", projectId: "p1" }

function seedProjects(roots: { id: string; path: string; isPrimary: boolean }[]) {
  useProjectStore.setState({
    projects: [{ id: "p1", name: "App", roots } as never],
  })
}

beforeEach(() => {
  mockBackend = true
  mockSnapshot = { target: null, vaultState: "unlocked", connectionState: "online" }
  mockPlatform = "tauri"
  mockCanMove = true
  seedProjects([{ id: "r1", path: "/repo", isPrimary: true }])
})

describe("useWorkspacePanelAvailability", () => {
  it("reports both available on the desktop for a conversation in a workspace", () => {
    const { result } = renderHook(() => useWorkspacePanelAvailability("s1", inProject))
    expect(result.current).toEqual({ host: null, workspace: null })
  })

  it("asks an unpaired browser to pair, for both panels", () => {
    mockBackend = false
    mockPlatform = "web"
    mockSnapshot = { target: null, vaultState: "unavailable", connectionState: "offline" }
    const { result } = renderHook(() => useWorkspacePanelAvailability("s1", inProject))
    expect(result.current.host?.reason).toBe("host-not-paired")
    expect(result.current.workspace?.reason).toBe("host-not-paired")
  })

  it("flags a paired Host that went offline", () => {
    mockPlatform = "web"
    mockSnapshot = {
      target: { kind: "companion", id: "h1" } as RuntimeSnapshot["target"],
      vaultState: "unlocked",
      connectionState: "offline",
    }
    const { result } = renderHook(() => useWorkspacePanelAvailability("s1", inProject))
    expect(result.current.host).toEqual({
      reason: "host-offline",
      recovery: {
        kind: "connect-host",
        intent: "reconnect",
        destination: { kind: "route", href: "/pair?mode=recover&state=offline" },
      },
    })
  })

  it("offers the workspace manager only once a dialog host listens", () => {
    seedProjects([])
    const { result } = renderHook(() => useWorkspacePanelAvailability("s1", inProject))
    expect(result.current.workspace).toEqual({ reason: "no-project-root" })

    let stop: () => void = () => undefined
    act(() => {
      stop = onWorkspaceDialogRequest(() => undefined)
    })
    expect(result.current.workspace).toEqual({
      reason: "no-project-root",
      recovery: { kind: "configure-project", projectId: "p1" },
    })
    act(() => stop())
    expect(result.current.workspace).toEqual({ reason: "no-project-root" })
  })

  it("offers a move for a conversation in no workspace, when the move menu has one", () => {
    const { result, rerender } = renderHook(
      ({ canMove }: { canMove: boolean }) => {
        mockCanMove = canMove
        return useWorkspacePanelAvailability("s1", { id: "s1" })
      },
      { initialProps: { canMove: true } }
    )
    expect(result.current.workspace).toEqual({
      reason: "no-project",
      recovery: { kind: "link-project", sessionId: "s1" },
    })
    rerender({ canMove: false })
    expect(result.current.workspace).toEqual({ reason: "no-project" })
  })

  it("keeps its identity while the answers do not change", () => {
    const { result, rerender } = renderHook(() => useWorkspacePanelAvailability("s1", inProject))
    const first = result.current
    rerender()
    expect(result.current).toBe(first)
  })
})
