import {
  SshWorkspaceBindingError,
  createSshWorkspaceExecutionContext,
  isSshWorkspaceSession,
  sshWorkspaceBinding,
  sshWorkspaceBindingOf,
  sshWorkspaceBindingOfContext,
  sshWorkspaceKey,
  sshWorkspaceLabel,
} from "./ssh-workspace-binding"

const BINDING = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }

describe("SSH workspace binding", () => {
  it("validates and normalizes", () => {
    expect(sshWorkspaceBinding(" ssh-1 ", "/srv//app/")).toEqual(BINDING)
    expect(() => sshWorkspaceBinding("", "/srv")).toThrow(SshWorkspaceBindingError)
    expect(() => sshWorkspaceBinding("ssh-1", "srv")).toThrow(/absolute/)
    expect(() => sshWorkspaceBinding("ssh-1", "/srv/../etc")).toThrow(SshWorkspaceBindingError)
  })

  it("reads a binding off a conversation or a context, and only the ssh kind", () => {
    const executionContext = createSshWorkspaceExecutionContext(BINDING, "task-1")
    expect(sshWorkspaceBindingOf({ executionContext })).toEqual(BINDING)
    expect(sshWorkspaceBindingOfContext(executionContext)).toEqual(BINDING)
    expect(isSshWorkspaceSession({ executionContext })).toBe(true)
    expect(
      isSshWorkspaceSession({
        executionContext: { workspaceBinding: { kind: "project", projectId: "p" } } as never,
      })
    ).toBe(false)
    expect(sshWorkspaceBindingOf(null)).toBeNull()
    expect(sshWorkspaceBindingOfContext(undefined)).toBeNull()
  })

  it("builds a context with no local root and no local workspace", () => {
    const context = createSshWorkspaceExecutionContext(BINDING, "task-1")
    expect(context).toEqual({
      location: "local",
      workspaceBinding: BINDING,
      projectId: "",
      projectRoot: "",
      taskWorkspace: { taskId: "task-1", workspaceKey: "ssh:ssh-1:/srv/app" },
    })
    expect(context.workspaceBinding).not.toBe(BINDING)
    expect(createSshWorkspaceExecutionContext(BINDING).taskWorkspace?.taskId).toMatch(
      /^task-workspace:/
    )
    expect(createSshWorkspaceExecutionContext(BINDING).taskWorkspace?.taskId).not.toBe(
      createSshWorkspaceExecutionContext(BINDING).taskWorkspace?.taskId
    )
  })

  it("keys and labels a folder", () => {
    expect(sshWorkspaceKey(BINDING)).toBe("ssh:ssh-1:/srv/app")
    expect(sshWorkspaceLabel(BINDING, { name: " Build ", host: "b.example" })).toBe(
      "Build:/srv/app"
    )
    expect(sshWorkspaceLabel(BINDING, { name: " ", host: "b.example" })).toBe("b.example:/srv/app")
    expect(sshWorkspaceLabel(BINDING, null)).toBe("?:/srv/app")
  })
})
