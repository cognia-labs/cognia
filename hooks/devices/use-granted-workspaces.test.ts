/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import type { GrantedWorkspace } from "@/lib/files/granted-workspace"

import { useGrantedWorkspaces } from "./use-granted-workspaces"

const WORKSPACES: GrantedWorkspace[] = [
  { workspaceId: "ws-a", displayName: "Alpha", capabilities: ["files.read"] },
]

afterEach(() => {
  __resetRuntimeSnapshotForTesting()
})

describe("useGrantedWorkspaces (ADR-0245)", () => {
  it("never asks without a paired Host: the desktop browses its own projects", () => {
    const load = jest.fn(async () => WORKSPACES)
    const { result } = renderHook(() => useGrantedWorkspaces({ load }))
    expect(result.current.status).toBe("idle")
    expect(result.current.workspaces).toBeNull()
    expect(load).not.toHaveBeenCalled()
  })

  it("asks a paired Host even before its feature manifest arrives", async () => {
    // A restricted device is refused the manifest (it needs host.observe);
    // the discovery command is not.
    setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "offline",
    })
    const load = jest.fn(async () => WORKSPACES)
    const { result } = renderHook(() => useGrantedWorkspaces({ load }))
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.workspaces).toEqual(WORKSPACES)
  })

  it("reports null for a device that browses by root", async () => {
    const load = jest.fn(async () => null)
    const { result } = renderHook(() => useGrantedWorkspaces({ load, force: true }))
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.workspaces).toBeNull()
  })

  it("surfaces a failed ask and asks again on refresh", async () => {
    const load = jest
      .fn<Promise<GrantedWorkspace[] | null>, []>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(WORKSPACES)
    const { result } = renderHook(() => useGrantedWorkspaces({ load, force: true }))
    await waitFor(() => expect(result.current.status).toBe("error"))
    expect(result.current.error).toBe("offline")
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.workspaces).toEqual(WORKSPACES)
    expect(load).toHaveBeenCalledTimes(2)
  })
})
