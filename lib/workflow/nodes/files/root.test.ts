/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"

const listWorkspaceRoots = jest.fn()
jest.mock("@/lib/files/workspace-fs", () => ({
  listWorkspaceRoots: (...a: unknown[]) => listWorkspaceRoots(...a),
}))

import { fsRootMode, optionalRelPath, requireRelPath, resolveFsRoot } from "./root"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"

function ctxWith(
  params: Record<string, unknown>,
  projectId?: string,
  workspaceRoot?: string
): StepExecutionContext {
  const origin = workspaceRoot ? { origin: { attended: true, workspaceRoot } } : {}
  return { params, projectId, ...origin } as unknown as StepExecutionContext
}

describe("resolveFsRoot", () => {
  beforeEach(() => {
    listWorkspaceRoots.mockReset()
    listWorkspaceRoots.mockResolvedValue([])
  })

  it("passes an explicit root through without a second opinion", async () => {
    // Deliberately a path no local root would contain. The authoritative
    // answer is the Host's `authorize_workspace_root`, which is per-Host, so a
    // check here would refuse paths a remote Host would have accepted.
    const resolved = await resolveFsRoot(
      ctxWith({ rootMode: "explicit", rootPath: "/srv/elsewhere" })
    )
    expect(resolved).toEqual({ root: "/srv/elsewhere", mode: "explicit" })
    expect(listWorkspaceRoots).not.toHaveBeenCalled()
  })

  it("refuses an explicit mode with no path, by name", async () => {
    await expect(resolveFsRoot(ctxWith({ rootMode: "explicit", rootPath: "  " }))).rejects.toThrow(
      /rootPath is empty/
    )
  })

  it("falls back to the Host's declared root when the run has no workspace", async () => {
    listWorkspaceRoots.mockResolvedValue([
      { path: "/srv/workspaces", source: "headless-workspaces-dir" },
    ])
    // This is the rung that makes a saved workflow portable: a brain declares
    // exactly the root it will accept, so this is an answer rather than a guess.
    expect(await resolveFsRoot(ctxWith({}))).toEqual({
      root: "/srv/workspaces",
      mode: "host-default",
    })
  })

  it("prefers the run's workspace over the Host default", async () => {
    listWorkspaceRoots.mockResolvedValue([{ path: "/srv/fallback", source: "desktop-project" }])
    const { getDb } = await import("@/lib/db/schema")
    await getDb().projects.put({
      id: "proj_1",
      name: "Proj",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      roots: [{ id: "r1", path: "/Users/me/proj", isPrimary: true }],
    } as never)

    expect(await resolveFsRoot(ctxWith({}, "proj_1"))).toEqual({
      root: "/Users/me/proj",
      mode: "project",
    })
    expect(listWorkspaceRoots).not.toHaveBeenCalled()
  })

  it("works in the run's own directory, not in the main checkout of its workspace", async () => {
    const { getDb } = await import("@/lib/db/schema")
    for (const id of ["proj_1", "proj_2"])
      await getDb().projects.put({
        id,
        name: id,
        createdAt: 1,
        updatedAt: 1,
        roots: [{ id: "r1", path: `/Users/me/${id}`, isPrimary: true }],
      } as never)

    expect(await resolveFsRoot(ctxWith({}, "proj_1", "/worktrees/task"))).toEqual({
      root: "/worktrees/task",
      mode: "project",
    })
    // A step that names a workspace means that one.
    expect(
      await resolveFsRoot(ctxWith({ projectId: "proj_2" }, "proj_1", "/worktrees/task"))
    ).toEqual({ root: "/Users/me/proj_2", mode: "project" })
  })

  it("never stands the main checkout in for a conversation that works elsewhere", async () => {
    const { getDb } = await import("@/lib/db/schema")
    await getDb().projects.bulkPut([
      { id: "local", name: "", createdAt: 1, updatedAt: 1, roots: [{ id: "r", path: "/main" }] },
      { id: "bare", name: "", createdAt: 1, updatedAt: 1, roots: [] },
    ] as never)
    listWorkspaceRoots.mockResolvedValue([{ path: "/srv", source: "headless-workspaces-dir" }])
    const origin = { attended: true, sessionId: "sandboxed" }
    const at = (projectId: string, params = {}) =>
      resolveFsRoot({ params, projectId, origin } as unknown as StepExecutionContext)

    await expect(at("local")).rejects.toMatchObject({ retryable: false })
    await expect(at("local")).rejects.toThrow(/works somewhere else/)
    // Named on the step, it is what the author asked for.
    await expect(at("local", { projectId: "local" })).resolves.toMatchObject({ root: "/main" })
    await expect(at("bare")).resolves.toEqual({ root: "/srv", mode: "host-default" })
  })

  describe("a workspace that cannot be the target", () => {
    beforeEach(async () => {
      listWorkspaceRoots.mockResolvedValue([{ path: "/other/project", source: "desktop-project" }])
      const { getDb } = await import("@/lib/db/schema")
      await getDb().projects.put({
        id: "no_folder",
        name: "Default",
        createdAt: 1,
        updatedAt: 1,
        roots: [],
      } as never)
    })

    it.each([
      ["the node names one that is gone", { projectId: "gone" }, "no_folder", /not on this Host/],
      ["the run's own is gone", {}, "gone", /not on this Host/],
      ["the node names one without a folder", { projectId: "no_folder" }, undefined, /no folder/],
      ["the run's own has no folder", {}, "no_folder", /no workspace root/],
    ])("fails when %s, and leaves another project's folder alone", async (_, params, run, why) => {
      await expect(resolveFsRoot(ctxWith(params, run))).rejects.toMatchObject({
        message: expect.stringMatching(why),
        retryable: false,
      })
    })

    it("still uses the Host's first root when the step asks for that", async () => {
      expect(await resolveFsRoot(ctxWith({ rootMode: "host-default" }, "gone"))).toEqual({
        root: "/other/project",
        mode: "host-default",
      })
    })

    it("uses a server's own workspaces directory for a run without a folder", async () => {
      listWorkspaceRoots.mockResolvedValue([{ path: "/srv", source: "headless-workspaces-dir" }])
      expect(await resolveFsRoot(ctxWith({}, "no_folder"))).toMatchObject({ root: "/srv" })
    })
  })

  it("names all three ways out when nothing resolves", async () => {
    await expect(resolveFsRoot(ctxWith({}))).rejects.toThrow(
      /workspace that has a folder.*explicit.*rootPath.*host-default/s
    )
  })

  it("marks the failure non-retryable, because no root now is no root on a retry", async () => {
    await expect(resolveFsRoot(ctxWith({}))).rejects.toMatchObject({ retryable: false })
  })
})

describe("fsRootMode", () => {
  it("defaults to the run's workspace for an unset or unknown mode", () => {
    expect(fsRootMode({})).toBe("project")
    expect(fsRootMode({ rootMode: "nonsense" })).toBe("project")
    expect(fsRootMode({ rootMode: "host-default" })).toBe("host-default")
    expect(fsRootMode({ rootMode: "explicit" })).toBe("explicit")
  })
})

describe("relPath validation", () => {
  it.each([
    ["/etc/passwd"],
    ["C:\\Windows\\system32"],
    [".."],
    ["../../etc/passwd"],
    ["..\\..\\etc\\passwd"],
  ])("rejects %s before any Host call", (relPath) => {
    expect(() => requireRelPath({ relPath }, "relPath", "action.fs.read")).toThrow(
      expect.objectContaining({ retryable: false })
    )
  })

  it("accepts an ordinary relative path, and one that merely contains ..", () => {
    expect(requireRelPath({ relPath: "docs/README.md" }, "relPath", "k")).toBe("docs/README.md")
    // Not a prefix, so not an escape. The Host canonicalises and is the real
    // boundary, so this check exists for error quality rather than for safety.
    expect(requireRelPath({ relPath: "a/../b.txt" }, "relPath", "k")).toBe("a/../b.txt")
  })

  it("requires a value, and treats whitespace as absent", () => {
    expect(() => requireRelPath({}, "relPath", "action.fs.read")).toThrow(/requires 'relPath'/)
    expect(() => requireRelPath({ relPath: "   " }, "relPath", "action.fs.read")).toThrow(
      /requires 'relPath'/
    )
  })

  it("lets an optional path be absent but still validates one that is present", () => {
    expect(optionalRelPath({}, "relPath", "k")).toBeUndefined()
    expect(optionalRelPath({ relPath: "src" }, "relPath", "k")).toBe("src")
    expect(() => optionalRelPath({ relPath: "/abs" }, "relPath", "k")).toThrow()
  })
})
