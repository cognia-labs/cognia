import { resolveHostTaskPlacement, type HostTaskPlacementSources } from "./host-task-placement"
import { createManagedWorkspaceContext } from "@/lib/task-workspace/managed-workspace"

function sources(overrides: Partial<HostTaskPlacementSources> = {}) {
  const selection = jest.fn(async () => ({ runtime: undefined }))
  return {
    sources: { isHost: () => true, selection, ...overrides } as HostTaskPlacementSources,
    selection,
  }
}

describe("resolveHostTaskPlacement", () => {
  it("keeps a session scratch in a container without consulting Default's opt-out", async () => {
    const { sources: s } = sources({
      selection: jest.fn(async () => ({
        runtime: { source: { kind: "auto" }, hostProcess: true, updatedAt: 1 },
      })) as never,
    })
    await expect(
      resolveHostTaskPlacement(
        {
          projectId: "project-default",
          executionContext: createManagedWorkspaceContext(
            "scratch",
            1,
            "/scratch",
            "project-default"
          ),
        },
        s
      )
    ).resolves.toEqual({ kind: "container" })
    expect(s.selection).not.toHaveBeenCalled()
  })

  it("overrides nothing on a host that is not always-on", async () => {
    const { sources: s, selection } = sources({ isHost: () => false })
    await expect(resolveHostTaskPlacement({ projectId: "p1" }, s)).resolves.toEqual({
      kind: "not-a-host",
    })
    expect(selection).not.toHaveBeenCalled()
  })

  it("puts every turn on an always-on host in a container by default", async () => {
    const { sources: s } = sources()
    await expect(resolveHostTaskPlacement({ projectId: "p1" }, s)).resolves.toEqual({
      kind: "container",
    })
    // A turn with no project, or no session at all, is no exception.
    await expect(resolveHostTaskPlacement({}, s)).resolves.toEqual({ kind: "container" })
    await expect(resolveHostTaskPlacement(null, s)).resolves.toEqual({ kind: "container" })
  })

  it("honours a project's opt-out to host processes, read from its session environment", async () => {
    const { sources: s, selection } = sources({
      selection: jest.fn(async () => ({
        runtime: { source: { kind: "auto" }, hostProcess: true, updatedAt: 1 } as const,
      })),
    })
    await expect(
      resolveHostTaskPlacement(
        {
          projectId: "legacy",
          executionContext: {
            projectId: "p1",
            environment: { kind: "environment", environmentId: "env-1" },
          } as never,
        },
        s
      )
    ).resolves.toEqual({ kind: "host-process", projectId: "p1" })
    expect(s.selection).toHaveBeenCalledWith("p1", {
      kind: "environment",
      environmentId: "env-1",
    })
    expect(selection).not.toHaveBeenCalled()
  })

  it.each([
    ["a minimum tier", { isolationMinimum: "gvisor" as const }, undefined],
    ["the sandbox policy", {}, { requireSandbox: true, requiredRuntimeCapabilities: [] }],
  ])("keeps an opted-out turn isolated when %s requires it", async (_name, runtime, policy) => {
    const { sources: s } = sources({
      selection: async () => ({
        runtime: { source: { kind: "auto" }, hostProcess: true, updatedAt: 1, ...runtime },
        policy,
      }),
    })
    await expect(resolveHostTaskPlacement({ projectId: "p1" }, s)).resolves.toEqual({
      kind: "container",
    })
  })

  it("keeps a turn in a container when the selection cannot be read", async () => {
    const { sources: s } = sources({
      selection: jest.fn(async () => {
        throw new Error("vault locked")
      }),
    })
    await expect(resolveHostTaskPlacement({ projectId: "p1" }, s)).resolves.toEqual({
      kind: "container",
    })
  })

  it("does not treat an explicit `false` as an opt-out", async () => {
    const { sources: s } = sources({
      selection: jest.fn(async () => ({
        runtime: { source: { kind: "auto" }, hostProcess: false, updatedAt: 1 } as const,
      })),
    })
    await expect(resolveHostTaskPlacement({ projectId: "p1" }, s)).resolves.toEqual({
      kind: "container",
    })
  })

  it("forbids hostProcess opt-out on multi-tenant deployments (F01)", async () => {
    const { sources: s } = sources({
      isMultiTenant: () => true,
      selection: jest.fn(async () => ({
        runtime: { source: { kind: "auto" }, hostProcess: true, updatedAt: 1 } as const,
      })),
    })
    await expect(resolveHostTaskPlacement({ projectId: "p1" }, s)).resolves.toEqual({
      kind: "container",
    })
  })
})
