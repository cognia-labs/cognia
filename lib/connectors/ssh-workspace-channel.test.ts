import {
  assertChannelMayLink,
  SSH_WORKSPACE_CHANNEL_REFUSAL,
  SshWorkspaceChannelRefusal,
} from "./ssh-workspace-channel"

describe("assertChannelMayLink", () => {
  it("refuses a conversation in a lightweight SSH workspace, naming bots and the binding", () => {
    let caught: unknown
    try {
      assertChannelMayLink({
        id: "remote",
        executionContext: {
          location: "local",
          workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
          projectId: "",
          projectRoot: "",
          taskWorkspace: { taskId: "task-workspace:1", workspaceKey: "ssh:ssh-1:/srv/app" },
        },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(SshWorkspaceChannelRefusal)
    expect(caught).toMatchObject({
      code: "ssh_workspace_needs_host",
      capability: "bots",
      sessionId: "remote",
      profileId: "ssh-1",
      remoteRoot: "/srv/app",
      message: SSH_WORKSPACE_CHANNEL_REFUSAL,
    })
    expect(SSH_WORKSPACE_CHANNEL_REFUSAL).toMatch(/Cognia Host/)
  })

  it("lets a local or unbound conversation link", () => {
    expect(() => assertChannelMayLink({ id: "plain" })).not.toThrow()
    expect(() =>
      assertChannelMayLink({
        id: "local",
        executionContext: {
          location: "local",
          projectId: "ws",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "task-workspace:2", workspaceKey: "ws" },
        },
      })
    ).not.toThrow()
  })
})
