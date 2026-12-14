const mockSessionRows = new Map<string, unknown>()
let mockSessionReadFails = false
jest.mock("@/lib/db/sessions", () => ({
  getSession: async (id: string) => {
    if (mockSessionReadFails) throw new Error("database closed")
    return mockSessionRows.get(id)
  },
}))

import {
  RemoteWorkspaceInheritanceError,
  assertSessionRemoteWorkspace,
  readConversationRemoteWorkspace,
  readInheritedRemoteWorkspace,
  remoteWorkspaceExecutionContext,
  remoteWorkspaceKey,
  remoteWorkspaceOf,
  sameRemoteWorkspace,
} from "./remote-workspace-inheritance"

const BINDING = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }
const OTHER = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/other" }

describe("remote workspace inheritance", () => {
  it("reads only an SSH binding, as a fresh object", () => {
    const row = { executionContext: remoteWorkspaceExecutionContext(BINDING, "t") }
    const binding = remoteWorkspaceOf(row)
    expect(binding).toEqual(BINDING)
    expect(binding).not.toBe(row.executionContext.workspaceBinding)
    expect(
      remoteWorkspaceOf({
        executionContext: { workspaceBinding: { kind: "project", projectId: "p" } },
      })
    ).toBeNull()
    expect(remoteWorkspaceOf({ executionContext: null })).toBeNull()
    expect(remoteWorkspaceOf(undefined)).toBeNull()
  })

  it("compares folders by profile and root", () => {
    expect(sameRemoteWorkspace(BINDING, { ...BINDING })).toBe(true)
    expect(sameRemoteWorkspace(BINDING, OTHER)).toBe(false)
    expect(sameRemoteWorkspace(BINDING, { ...BINDING, profileId: "ssh-2" })).toBe(false)
    expect(sameRemoteWorkspace(null, undefined)).toBe(true)
    expect(sameRemoteWorkspace(BINDING, null)).toBe(false)
    expect(sameRemoteWorkspace(null, BINDING)).toBe(false)
  })

  it("builds a context with no local root and a task workspace keyed by the folder", () => {
    expect(remoteWorkspaceExecutionContext(BINDING, "task-workspace:child")).toEqual({
      location: "local",
      workspaceBinding: BINDING,
      projectId: "",
      projectRoot: "",
      taskWorkspace: { taskId: "task-workspace:child", workspaceKey: "ssh:ssh-1:/srv/app" },
    })
    expect(remoteWorkspaceKey(BINDING)).toBe("ssh:ssh-1:/srv/app")
    const minted = remoteWorkspaceExecutionContext(BINDING)
    expect(minted.taskWorkspace.taskId).toMatch(/^task-workspace:/)
    expect(minted.taskWorkspace.taskId).not.toBe(
      remoteWorkspaceExecutionContext(BINDING).taskWorkspace.taskId
    )
  })

  it("hands a child its parent's binding, none for a local or missing parent", async () => {
    const rows: Record<string, unknown> = {
      remote: { executionContext: remoteWorkspaceExecutionContext(BINDING, "t") },
      local: { executionContext: { workspaceBinding: { kind: "project", projectId: "p" } } },
    }
    const getSession = jest.fn(async (id: string) => rows[id] as never)
    await expect(readInheritedRemoteWorkspace("remote", getSession)).resolves.toEqual(BINDING)
    await expect(readInheritedRemoteWorkspace("local", getSession)).resolves.toBeNull()
    await expect(readInheritedRemoteWorkspace("missing", getSession)).resolves.toBeNull()
  })

  it("refuses the child when the parent's row cannot be read", async () => {
    const read = readInheritedRemoteWorkspace("chat-1", async () => {
      throw new Error("database closed")
    })
    await expect(read).rejects.toBeInstanceOf(RemoteWorkspaceInheritanceError)
    await expect(read).rejects.toMatchObject({
      code: "remote_workspace_inheritance_failed",
      message: expect.stringContaining("database closed"),
    })
  })

  it("refuses a session that does not work where its run was launched", () => {
    const remote = { id: "child", executionContext: remoteWorkspaceExecutionContext(BINDING, "t") }
    expect(() => assertSessionRemoteWorkspace(remote, BINDING)).not.toThrow()
    expect(() => assertSessionRemoteWorkspace({ id: "plain" }, null)).not.toThrow()
    expect(() => assertSessionRemoteWorkspace({ id: "plain" }, BINDING)).toThrow(
      RemoteWorkspaceInheritanceError
    )
    expect(() => assertSessionRemoteWorkspace(remote, OTHER)).toThrow(
      /works in ssh:ssh-1:\/srv\/app, but its run was launched for ssh:ssh-1:\/srv\/other/
    )
    expect(() => assertSessionRemoteWorkspace(remote, undefined)).toThrow(/this desktop/)
  })

  describe("reading a conversation's folder", () => {
    afterEach(() => {
      mockSessionRows.clear()
      mockSessionReadFails = false
    })

    it("reads a room member's folder from its room, whose sub-session has no row", async () => {
      mockSessionRows.set("room-1", { executionContext: remoteWorkspaceExecutionContext(BINDING) })
      await expect(readConversationRemoteWorkspace("room-1")).resolves.toEqual(BINDING)
      await expect(readConversationRemoteWorkspace("room-1::char::coder::turn-7")).resolves.toEqual(
        BINDING
      )
      await expect(readConversationRemoteWorkspace("local-chat")).resolves.toBeNull()
    })

    it("throws when the conversation cannot be read", async () => {
      mockSessionReadFails = true
      await expect(readConversationRemoteWorkspace("room-1")).rejects.toBeInstanceOf(
        RemoteWorkspaceInheritanceError
      )
    })
  })
})
