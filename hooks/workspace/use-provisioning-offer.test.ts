/** @jest-environment jsdom */

import { act, renderHook, waitFor } from "@testing-library/react"

import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

let mockProjects: Array<Partial<Project>> = []

// `mock`-prefixed so the hoisted `jest.mock` factory may close over it.
const mockUpdateProject = jest.fn()
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ projects: mockProjects }),
    { getState: () => ({ projects: mockProjects, updateProject: mockUpdateProject }) }
  ),
}))

import { useProvisioningOffer } from "./use-provisioning-offer"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"

/** The repository root as the file bridge reports it, ignored entries included. */
const ALL = [
  { name: "package.json", isDir: false },
  { name: "pnpm-lock.yaml", isDir: false },
  { name: "node_modules", isDir: true },
  { name: ".env", isDir: false },
  { name: "src", isDir: true },
]
/** The same listing with `.gitignore` respected — the ignored ones are absent. */
const VISIBLE = ALL.filter((entry) => !["node_modules", ".env"].includes(entry.name))

function deps(over: Record<string, unknown> = {}) {
  return {
    listRoot: jest.fn(async (_root: string, includeIgnored: boolean) =>
      includeIgnored ? ALL : VISIBLE
    ),
    probePnpm: jest.fn(async () => "unsupported" as const),
    readMise: jest.fn(async () => null),
    applyToWorkspace: mockUpdateProject,
    ...over,
  }
}

beforeEach(() => {
  clearActiveRuntimeTargetContext()
  mockProjects = [{ id: "p1" }]
  mockUpdateProject.mockClear()
})

describe("useProvisioningOffer", () => {
  it("derives the ignored set by subtracting the two listings", async () => {
    const { result } = renderHook(() => useProvisioningOffer("p1", "/repos/app", deps()))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.candidates.map((candidate) => candidate.id)).toEqual([
      "cacheLink:node_modules",
      "include:.env",
    ])
    expect(result.current.pending).toHaveLength(2)
  })

  it("stops offering what the workspace already answered", async () => {
    mockProjects = [
      { id: "p1", workspaceProvisioning: { accepted: [], reviewed: ["include:.env"] } },
    ]
    const { result } = renderHook(() => useProvisioningOffer("p1", "/repos/app", deps()))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.pending.map((candidate) => candidate.id)).toEqual([
      "cacheLink:node_modules",
    ])
  })

  it("writes the decision onto the workspace row", async () => {
    const { result } = renderHook(() => useProvisioningOffer("p1", "/repos/app", deps()))
    await waitFor(() => expect(result.current.loading).toBe(false))
    act(() => result.current.decide(["cacheLink:node_modules"], true))
    expect(mockUpdateProject).toHaveBeenCalledWith("p1", {
      workspaceProvisioning: {
        accepted: ["cacheLink:node_modules"],
        reviewed: ["cacheLink:node_modules"],
      },
    })
  })

  it("suppresses the node_modules share when pnpm already has a global store", async () => {
    const { result } = renderHook(() =>
      useProvisioningOffer("p1", "/repos/app", deps({ probePnpm: async () => "enabled" }))
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.pnpm).toBe("enabled")
    expect(result.current.candidates.map((candidate) => candidate.id)).toEqual(["include:.env"])
  })

  it("reads the mise files only when the root has a mise config, and offers the step", async () => {
    const plain = deps()
    const { result: withoutMise } = renderHook(() =>
      useProvisioningOffer("p1", "/repos/app", plain)
    )
    await waitFor(() => expect(withoutMise.current.loading).toBe(false))
    expect(plain.readMise).not.toHaveBeenCalled()

    const withConfig = [...ALL, { name: "mise.toml", isDir: false }]
    const injected = deps({
      listRoot: jest.fn(async (_root: string, includeIgnored: boolean) =>
        includeIgnored
          ? withConfig
          : withConfig.filter((entry) => VISIBLE.includes(entry) || entry.name === "mise.toml")
      ),
      readMise: jest.fn(async () => ({ files: ["mise.toml"], digest: "0123456789abcdef" })),
    })
    const { result } = renderHook(() => useProvisioningOffer("p1", "/repos/mise", injected))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(injected.readMise).toHaveBeenCalledWith("/repos/mise")
    expect(result.current.candidates.map((candidate) => candidate.id)).toContain(
      "setupStep:mise@0123456789abcdef"
    )
  })

  it("proposes nothing and probes nothing without an execution root", async () => {
    const injected = deps()
    const { result } = renderHook(() => useProvisioningOffer("p1", null, injected))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.candidates).toEqual([])
    expect(injected.listRoot).not.toHaveBeenCalled()
    expect(injected.probePnpm).not.toHaveBeenCalled()
  })

  it("falls back to an empty offer when the listing fails", async () => {
    // A card that shows a stale proposal after the folder went away is worse
    // than one that shows none.
    const { result } = renderHook(() =>
      useProvisioningOffer(
        "p1",
        "/repos/app",
        deps({
          listRoot: async () => {
            throw new Error("ENOENT")
          },
        })
      )
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.candidates).toEqual([])
    // …and says the empty offer is a failed look, not a finding about the repository.
    expect(result.current.failed).toBe(true)
  })

  it("reports a successful look as not failed, even when it finds nothing", async () => {
    const { result } = renderHook(() =>
      useProvisioningOffer("p1", "/repos/app", deps({ listRoot: async () => [] }))
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.failed).toBe(false)
    expect(result.current.unavailable).toBeNull()
  })

  it("lists nothing where this runtime cannot list files, and says why", async () => {
    const injected = deps({
      readGate: { available: false, reason: "Pair a host to read files." },
    })
    const { result } = renderHook(() => useProvisioningOffer("p1", "/repos/app", injected))
    expect(result.current.unavailable).toBe("Pair a host to read files.")
    expect(result.current.loading).toBe(false)
    await Promise.resolve()
    expect(injected.listRoot).not.toHaveBeenCalled()
  })

  it("ignores a decision when the workspace is unknown", async () => {
    mockProjects = []
    const { result } = renderHook(() => useProvisioningOffer("missing", "/repos/app", deps()))
    await waitFor(() => expect(result.current.loading).toBe(false))
    act(() => result.current.decide(["cacheLink:node_modules"], true))
    expect(mockUpdateProject).not.toHaveBeenCalled()
  })

  it("invalidates and re-probes provisioning candidates when the active Host switches (F9)", async () => {
    setActiveRuntimeTargetContext("acct-01", "host-a", 1)
    const listRoot = jest
      .fn()
      .mockResolvedValueOnce(ALL)
      .mockResolvedValueOnce(VISIBLE)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
    const { result } = renderHook(() =>
      useProvisioningOffer("p1", "/repos/app", deps({ listRoot }))
    )
    await waitFor(() => expect(result.current.candidates).toHaveLength(2))

    act(() => {
      setActiveRuntimeTargetContext("acct-01", "host-b", 2)
    })
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(listRoot).toHaveBeenCalledTimes(4)
    expect(result.current.candidates).toEqual([])
  })
})
