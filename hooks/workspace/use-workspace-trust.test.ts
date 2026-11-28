/**
 * @jest-environment jsdom
 */
import { renderHook, waitFor, act } from "@testing-library/react"
import { useWorkspaceTrust } from "./use-workspace-trust"
import { useProjectStore } from "@/stores/project/project-store"
import * as hostTrust from "@/lib/workspace/host-trust"
import * as trustActions from "@/lib/workspace/trust-actions"

jest.mock("@/lib/workspace/host-trust")
jest.mock("@/lib/workspace/trust-actions")

const host = hostTrust as jest.Mocked<typeof hostTrust>
const actions = trustActions as jest.Mocked<typeof trustActions>

const trustListeners = new Set<() => void>()
let trustChanges = 0

beforeEach(() => {
  useProjectStore.setState({ projects: [], activeProjectId: null, loaded: true })
  host.isHostTrusted.mockResolvedValue(false)
  host.onHostTrustChange.mockImplementation((listener) => {
    trustListeners.add(listener)
    return () => trustListeners.delete(listener)
  })
  host.hostTrustVersion.mockImplementation(() => trustChanges)
  actions.trustWorkspaceRoot.mockResolvedValue({
    path: "/a",
    canonical: "/a",
    root: "/a",
    enforce: true,
    restricted: false,
  })
})

function seedActive(roots: { id: string; path: string; isPrimary?: boolean }[]) {
  const p = useProjectStore.getState().createProject({ name: "W", roots })
  act(() => useProjectStore.getState().setActiveProject(p.id))
  return p
}

it("restricted=false when no active workspace", async () => {
  const { result } = renderHook(() => useWorkspaceTrust())
  await waitFor(() => expect(result.current.restricted).toBe(false))
})

it("restricted=false for a rootless workspace", async () => {
  seedActive([])
  const { result } = renderHook(() => useWorkspaceTrust())
  await waitFor(() => expect(result.current.restricted).toBe(false))
})

it("restricted=true when a root is untrusted", async () => {
  seedActive([{ id: "r", path: "/a", isPrimary: true }])
  const { result } = renderHook(() => useWorkspaceTrust())
  await waitFor(() => expect(result.current.restricted).toBe(true))
  expect(result.current.untrustedRoots.map((r) => r.path)).toEqual(["/a"])
})

it("restricted=false when every root is trusted", async () => {
  host.isHostTrusted.mockResolvedValue(true)
  seedActive([
    { id: "r1", path: "/a", isPrimary: true },
    { id: "r2", path: "/b" },
  ])
  const { result } = renderHook(() => useWorkspaceTrust())
  await waitFor(() => expect(result.current.trustState["/a"]).toBe("trusted"))
  expect(result.current.restricted).toBe(false)
})

it("asks the Host on every platform: no client is exempt (T01)", async () => {
  seedActive([{ id: "r", path: "/a", isPrimary: true }])
  const { result } = renderHook(() => useWorkspaceTrust())
  await waitFor(() => expect(result.current.restricted).toBe(true))
  expect(host.isHostTrusted).toHaveBeenCalledWith("/a")
})

it("trustAll trusts every untrusted root and flips restricted", async () => {
  seedActive([{ id: "r", path: "/a", isPrimary: true }])
  const { result } = renderHook(() => useWorkspaceTrust())
  await waitFor(() => expect(result.current.restricted).toBe(true))
  host.isHostTrusted.mockResolvedValue(true)
  await act(async () => {
    await result.current.trustAll()
  })
  await waitFor(() => expect(result.current.restricted).toBe(false))
  expect(actions.trustWorkspaceRoot).toHaveBeenCalledWith("/a")
})

it("trustRoot trusts a single path and refreshes", async () => {
  seedActive([
    { id: "r1", path: "/a", isPrimary: true },
    { id: "r2", path: "/b" },
  ])
  const { result } = renderHook(() => useWorkspaceTrust())
  await waitFor(() => expect(result.current.untrustedRoots).toHaveLength(2))
  await act(async () => {
    await result.current.trustRoot("/a")
  })
  expect(actions.trustWorkspaceRoot).toHaveBeenCalledWith("/a")
})

it("re-reads after a trust change made elsewhere in the app", async () => {
  seedActive([{ id: "a", path: "/a", isPrimary: true }])
  const { result } = renderHook(() => useWorkspaceTrust())
  await waitFor(() => expect(result.current.restricted).toBe(true))
  host.isHostTrusted.mockResolvedValue(true)
  act(() => {
    trustChanges += 1
    for (const listener of trustListeners) listener()
  })
  await waitFor(() => expect(result.current.restricted).toBe(false))
})
