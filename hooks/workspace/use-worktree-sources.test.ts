/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { buildLocalHostFeatureManifest } from "@/lib/platform/host-feature-manifest"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

const mockRead = jest.fn()
jest.mock("@/lib/plugin/discovery/client", () => ({
  readWorktreeSources: (...args: unknown[]) => mockRead(...args),
}))
let mockTauri = true
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: () => mockTauri,
}))
let mockSnapshot: object = { target: null }
jest.mock("@/hooks/use-runtime-snapshot", () => ({ useRuntimeSnapshot: () => mockSnapshot }))

import { useWorktreeSources } from "./use-worktree-sources"

const known = new Map([["/w/a", ["Orca"]]])
const signalOf = (call: number): AbortSignal => mockRead.mock.calls[call][3]

beforeEach(() => {
  mockTauri = true
  mockSnapshot = { target: null }
  mockRead.mockReset().mockResolvedValue(known)
  useRemoteHostStore.setState({ hosts: [], activeHostId: null })
})

it("asks for the rows once, not for each render", async () => {
  const { result, rerender } = renderHook(({ paths }) => useWorktreeSources(paths), {
    initialProps: { paths: ["/w/a"] },
  })
  await waitFor(() => expect(result.current.get("/w/a")).toEqual(["Orca"]))
  rerender({ paths: ["/w/a"] })
  expect(mockRead).toHaveBeenCalledTimes(1)
  expect(mockRead.mock.calls[0].slice(0, 3)).toEqual([null, ["/w/a"], expect.any(String)])
  rerender({ paths: ["/w/b"] })
  expect(signalOf(0).aborted).toBe(true)
  expect(result.current.size).toBe(0)
})

it("asks the Host that Cognia works on", () => {
  const host = (id: string, featureManifest?: object) => ({ id, config: {}, featureManifest })
  act(() =>
    useRemoteHostStore.setState({
      hosts: [
        host(
          "new",
          buildLocalHostFeatureManifest({ platform: "tauri", deviceGrants: ["process.spawn"] })
        ),
        host("old"),
      ] as never,
      activeHostId: "new",
    })
  )
  renderHook(() => useWorktreeSources(["/w/a"])).unmount()
  expect(mockRead.mock.calls[0][0]).toBe("new")
  act(() => useRemoteHostStore.setState({ activeHostId: "old" }))
  renderHook(() => useWorktreeSources(["/w/a"]))
  expect(mockRead).toHaveBeenCalledTimes(1)
})

it("asks a paired Host only when it knows the command and this device may", () => {
  mockTauri = false
  const paired = (host: object) => ({ target: { kind: "companion", id: "h1" }, host })
  mockSnapshot = paired({ compatible: true, operations: ["discovery_read"] })
  renderHook(() => useWorktreeSources(["/w/a"])).unmount()
  expect(mockRead.mock.calls[0][0]).toBe("companion:h1")
  for (const host of [
    { compatible: true, operations: [] },
    { compatible: true, operations: ["discovery_read"], grants: ["workspace.read"] },
  ]) {
    mockSnapshot = paired(host)
    renderHook(() => useWorktreeSources(["/w/a"])).unmount()
  }
  mockSnapshot = { target: null }
  renderHook(() => useWorktreeSources(["/w/a"]))
  expect(mockRead).toHaveBeenCalledTimes(1)
})

it("has no badge without rows or when the Host does not answer", async () => {
  mockRead.mockRejectedValue(new Error("offline"))
  renderHook(() => useWorktreeSources(null))
  renderHook(() => useWorktreeSources([]))
  expect(mockRead).not.toHaveBeenCalled()
  const { result } = renderHook(() => useWorktreeSources(["/w/a"]))
  await act(async () => undefined)
  expect(result.current.size).toBe(0)
})
