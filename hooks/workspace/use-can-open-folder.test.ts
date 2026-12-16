/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"

const gateMock = jest.fn((command: string) => ({
  available: command === "never",
  reason: null as string | null,
}))
jest.mock("@/hooks/workspace/use-workspace-command-gate", () => ({
  useWorkspaceCommandGate: () => gateMock,
}))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => false) }))
jest.mock("@/lib/workspace/project-writes", () => ({
  useIsPairedWorkspaceClient: jest.fn(() => false),
}))

import { isTauri } from "@/lib/tauri"
import { useIsPairedWorkspaceClient } from "@/lib/workspace/project-writes"

import { useCanOpenFolder } from "./use-can-open-folder"

const isTauriMock = isTauri as jest.Mock
const pairedMock = useIsPairedWorkspaceClient as jest.Mock

function canOpen(): boolean {
  return renderHook(() => useCanOpenFolder()).result.current
}

beforeEach(() => {
  isTauriMock.mockReturnValue(false)
  pairedMock.mockReturnValue(false)
  gateMock.mockImplementation(() => ({ available: false, reason: "no host" }))
})

describe("useCanOpenFolder", () => {
  it("is true on the desktop, which has a native chooser", () => {
    isTauriMock.mockReturnValue(true)
    expect(canOpen()).toBe(true)
  })

  it("is true for a paired client that can walk the host's filesystem", () => {
    pairedMock.mockReturnValue(true)
    gateMock.mockImplementation((command: string) => ({
      available: command === "fs_list_workspace_dir",
      reason: null,
    }))
    expect(canOpen()).toBe(true)
    expect(gateMock).toHaveBeenCalledWith("fs_list_workspace_dir")
  })

  it("asks the host, not the local chooser, for a paired desktop shell", () => {
    // A desktop steering a paired host opens folders on the host.
    isTauriMock.mockReturnValue(true)
    pairedMock.mockReturnValue(true)
    expect(canOpen()).toBe(false)
  })

  it("is false on an unpaired browser: no chooser and no host to walk", () => {
    expect(canOpen()).toBe(false)
  })
})
