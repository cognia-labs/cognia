/**
 * @jest-environment jsdom
 */
import type { ChatSession } from "@cognia/agent-config-types"

import { createSshWorkspaceExecutionContext } from "./ssh-workspace-binding"
import {
  SSH_WORKSPACE_OPEN_EVENT,
  bindNewConversationToSshWorkspace,
  hasSshWorkspaceOpenHost,
  onSshWorkspaceOpenRequest,
  posixShellQuote,
  recentSshWorkspaces,
  requestSshWorkspaceOpen,
  sshWorkspaceCdCommand,
  subscribeSshWorkspaceOpenHost,
} from "./ssh-workspace-open"

describe("the open request", () => {
  it("reaches the dialog host with only the fields that were given", () => {
    const heard: unknown[] = []
    const stop = onSshWorkspaceOpenRequest((request) => heard.push(request))
    requestSshWorkspaceOpen({ profileId: "ssh-1" })
    requestSshWorkspaceOpen({ profileId: "ssh-1", remoteRoot: "/srv/app" })
    requestSshWorkspaceOpen()
    stop()
    requestSshWorkspaceOpen({ profileId: "late" })
    expect(heard).toEqual([
      { profileId: "ssh-1" },
      { profileId: "ssh-1", remoteRoot: "/srv/app" },
      {},
    ])
  })

  it("tracks whether a dialog host is listening", () => {
    const changes = jest.fn()
    const unsubscribe = subscribeSshWorkspaceOpenHost(changes)
    expect(hasSshWorkspaceOpenHost()).toBe(false)
    const stop = onSshWorkspaceOpenRequest(() => {})
    expect(hasSshWorkspaceOpenHost()).toBe(true)
    stop()
    stop()
    expect(hasSshWorkspaceOpenHost()).toBe(false)
    expect(changes).toHaveBeenCalledTimes(2)
    unsubscribe()
  })

  it("treats a malformed event detail as an empty request", () => {
    const heard: unknown[] = []
    const stop = onSshWorkspaceOpenRequest((request) => heard.push(request))
    window.dispatchEvent(new CustomEvent(SSH_WORKSPACE_OPEN_EVENT, { detail: "nonsense" }))
    stop()
    expect(heard).toEqual([{}])
  })
})

describe("recent remote workspaces", () => {
  const chat = (
    id: string,
    profileId: string,
    remoteRoot: string,
    updatedAt: number,
    createdAt = 1
  ) =>
    ({
      id,
      updatedAt,
      createdAt,
      executionContext: createSshWorkspaceExecutionContext(
        { kind: "ssh", profileId, remoteRoot },
        id
      ),
    }) as unknown as ChatSession

  it("reads them back from the conversations: one per folder, newest first, bounded", () => {
    const recents = recentSshWorkspaces(
      [
        chat("a", "ssh-1", "/srv/app", 10),
        chat("b", "ssh-1", "/srv/app", 30),
        chat("c", "ssh-2", "/data", 20),
        chat("d", "ssh-2", "/old", 0, 5),
        { id: "local", updatedAt: 99, createdAt: 1 } as unknown as ChatSession,
      ],
      2
    )
    expect(recents).toEqual([
      {
        binding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
        lastUsedAt: 30,
        sessionId: "b",
      },
      {
        binding: { kind: "ssh", profileId: "ssh-2", remoteRoot: "/data" },
        lastUsedAt: 20,
        sessionId: "c",
      },
    ])
  })
})

describe("the terminal tab's first command", () => {
  it("quotes the folder for a POSIX shell", () => {
    expect(posixShellQuote("/srv/my app")).toBe("'/srv/my app'")
    expect(posixShellQuote("/srv/it's")).toBe("'/srv/it'\\''s'")
    expect(sshWorkspaceCdCommand("/srv/it's")).toBe("cd '/srv/it'\\''s'\r")
  })
})

describe("binding a new conversation", () => {
  it("starts it on the built-in engine with the folder in its first row, remembering nothing", async () => {
    const startNewSession = jest.fn(async () => ({ id: "chat-1" }))
    const result = await bindNewConversationToSshWorkspace(
      { profileId: "ssh-1", remoteRoot: "/srv//app/", title: "Build:/srv/app" },
      {
        startNewSession,
        builtinRuntime: () => ({ kind: "builtin", engine: "claude-agent-sdk" }),
      }
    )
    expect(result).toEqual({
      sessionId: "chat-1",
      binding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
    })
    expect(startNewSession).toHaveBeenCalledWith({
      title: "Build:/srv/app",
      executionContext: expect.objectContaining({
        location: "local",
        projectRoot: "",
        workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
      }),
      runtimeRef: { kind: "builtin", engine: "claude-agent-sdk" },
      rememberChoice: false,
    })
  })

  it("refuses an invalid folder before creating anything", async () => {
    const startNewSession = jest.fn()
    await expect(
      bindNewConversationToSshWorkspace(
        { profileId: "ssh-1", remoteRoot: "relative", title: "x" },
        { startNewSession, builtinRuntime: () => ({ kind: "builtin", engine: "ai-sdk" }) }
      )
    ).rejects.toThrow(/absolute/)
    expect(startNewSession).not.toHaveBeenCalled()
  })
})
