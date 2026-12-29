import { resolveHostTaskPlacement, type HostTaskPlacementSources } from "./host-task-placement"
import { FOLLOWS_HOST } from "@/lib/project-environment/runtime-selection"
import { createManagedWorkspaceContext } from "@/lib/task-workspace/managed-workspace"

const PROCESS = { runtime: { ...FOLLOWS_HOST, target: { kind: "process" as const } } }

function sources(overrides: Partial<HostTaskPlacementSources> = {}) {
  const selection = jest.fn(async () => ({ runtime: undefined }))
  return {
    sources: {
      isHost: () => true,
      host: async () => ({ alwaysOn: true, multiTenant: false }),
      selection,
      ...overrides,
    } as HostTaskPlacementSources,
    selection,
  }
}

describe("resolveHostTaskPlacement", () => {
  it("keeps a session scratch in a container without consulting Default's setting", async () => {
    const { sources: s } = sources({
      selection: jest.fn(async () => PROCESS),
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

  it("follows the ordinary ladder for a project set to a Host process, read from its session environment", async () => {
    const { sources: s, selection } = sources({
      selection: jest.fn(async () => PROCESS),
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
  ])(
    "keeps a turn set to a Host process in the container tier when %s requires isolation",
    async (_name, runtime, policy) => {
      const { sources: s } = sources({
        selection: async () => ({
          runtime: { ...PROCESS.runtime, ...runtime },
          policy,
        }),
      })
      await expect(resolveHostTaskPlacement({ projectId: "p1" }, s)).resolves.toEqual({
        kind: "container",
      })
    }
  )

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

  it("needs the Host's own terms only for a project set to a Host process", async () => {
    const host = jest.fn(async () => ({ alwaysOn: true, multiTenant: false }))
    for (const kind of ["follow", "auto", "local"] as const) {
      const { sources: s } = sources({
        host,
        selection: async () => ({ runtime: { ...FOLLOWS_HOST, target: { kind } } }),
      })
      await expect(resolveHostTaskPlacement({ projectId: "p1" }, s)).resolves.toEqual({
        kind: "container",
      })
    }
    expect(host).not.toHaveBeenCalled()
  })

  it("keeps a Host process in the container tier of a Host an organization shares (F01)", async () => {
    const { sources: s } = sources({
      host: async () => ({ alwaysOn: true, multiTenant: true }),
      selection: async () => PROCESS,
    })
    await expect(resolveHostTaskPlacement({ projectId: "p1" }, s)).resolves.toEqual({
      kind: "container",
    })
  })
})
