import { useChatStore } from "@/stores/chat/chat-store"
import {
  runChatSend,
  isRemoteWorkspaceTurn,
  pinnedLocalTurnCwd,
  remoteWorkspaceLaneRefusal,
  squadStartRefusal,
  type AgentChatSendContext,
} from "./agent-chat-send"

function context(overrides: Partial<AgentChatSendContext> = {}) {
  return {
    tInlineErr: ((key: string) => `inline:${key}`) as unknown as AgentChatSendContext["tInlineErr"],
    refuseCapturedTurn: jest.fn(() => false),
    ...overrides,
  } as unknown as AgentChatSendContext
}

beforeEach(() => {
  useChatStore.setState({ activeSessionId: null } as never)
})

it("refuses without a session and says so in the chat", async () => {
  const setError = jest.spyOn(useChatStore.getState(), "setError")
  await expect(runChatSend(context(), "hello")).resolves.toBe(false)
  expect(setError).toHaveBeenCalledWith("inline:noSession")

  await expect(runChatSend(context(), "hello", undefined, { throwOnError: true })).rejects.toThrow(
    "inline:noSession"
  )
})

it("refuses an empty turn before anything reaches the transcript", async () => {
  const ctx = context()
  await expect(runChatSend(ctx, "   ", undefined, { sessionId: "chat" })).resolves.toBe(false)
  await expect(runChatSend(ctx, [], undefined, { sessionId: "chat" })).resolves.toBe(false)
  await expect(
    runChatSend(ctx, "", undefined, { sessionId: "chat", throwOnError: true })
  ).rejects.toThrow("empty_chat_turn")
  expect(ctx.refuseCapturedTurn).not.toHaveBeenCalled()
})

it("rejects a turn while another surface holds the session's turn", async () => {
  const ctx = context({ refuseCapturedTurn: jest.fn(() => true) })
  await expect(runChatSend(ctx, "hello", undefined, { sessionId: "chat" })).rejects.toThrow(
    "session_turn_busy"
  )
  expect(ctx.refuseCapturedTurn).toHaveBeenCalledWith("chat")
})

describe("a turn in a lightweight SSH workspace", () => {
  const ssh = {
    location: "local",
    projectRoot: "",
    workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
  }
  const local = { location: "local", projectRoot: "/repo", workspaceBinding: undefined }

  it("is recognized from the conversation's binding alone", () => {
    expect(isRemoteWorkspaceTurn(ssh)).toBe(true)
    expect(isRemoteWorkspaceTurn(local)).toBe(false)
    expect(isRemoteWorkspaceTurn({ workspaceBinding: { kind: "project" } })).toBe(false)
    expect(isRemoteWorkspaceTurn(null)).toBe(false)
  })

  it("never pins its empty projectRoot mirror as the cwd", () => {
    expect(pinnedLocalTurnCwd(ssh, false)).toBeNull()
    // A local folder still pins its root; a zero-tool turn and a managed
    // worktree never do.
    expect(pinnedLocalTurnCwd(local, false)).toBe("/repo")
    expect(pinnedLocalTurnCwd(local, true)).toBeNull()
    expect(pinnedLocalTurnCwd({ ...local, location: "managedWorktree" }, false)).toBeNull()
    expect(pinnedLocalTurnCwd(undefined, false)).toBeNull()
  })

  it("is refused on any lane but the built-in agent, saying why", () => {
    const tInlineErr = ((key: string) =>
      `inline:${key}`) as unknown as AgentChatSendContext["tInlineErr"]
    const external = remoteWorkspaceLaneRefusal({
      remoteWorkspaceTurn: true,
      turnRuntimeRef: { kind: "external", agentId: "codex" },
      sessionId: "s1",
      tInlineErr,
    })
    expect(external).toMatchObject({
      code: "capabilityUnsatisfied",
      message: "inline:sshWorkspaceBuiltinOnly",
    })
    expect(
      remoteWorkspaceLaneRefusal({
        remoteWorkspaceTurn: true,
        turnRuntimeRef: { kind: "host", configId: "cfg" } as never,
        sessionId: "s1",
        tInlineErr,
      })
    ).not.toBeNull()
    // The built-in agent (no routed lane) runs; another conversation's
    // external lane is none of this guard's business.
    expect(
      remoteWorkspaceLaneRefusal({
        remoteWorkspaceTurn: true,
        turnRuntimeRef: null,
        sessionId: "s1",
        tInlineErr,
      })
    ).toBeNull()
    expect(
      remoteWorkspaceLaneRefusal({
        remoteWorkspaceTurn: false,
        turnRuntimeRef: { kind: "external", agentId: "codex" },
        sessionId: "s1",
        tInlineErr,
      })
    ).toBeNull()
  })

  it("tells a conversation whose Squad cannot follow it to the SSH host why", () => {
    const tInlineErr = ((key: string) =>
      `inline:${key}`) as unknown as AgentChatSendContext["tInlineErr"]
    expect(
      squadStartRefusal(
        { reason: "remote_workspace" },
        { sessionId: "s1", squadId: "sq1", tInlineErr }
      )
    ).toMatchObject({
      code: "capabilityUnsatisfied",
      message: "inline:sshWorkspaceSquad",
      meta: { sessionId: "s1", extra: { squadId: "sq1" } },
    })
    // Every other refusal keeps its own code and detail.
    expect(
      squadStartRefusal(
        { reason: "already_running", runId: "run-1" },
        { sessionId: "s1", squadId: "sq1", tInlineErr }
      )
    ).toMatchObject({
      code: "squadAlreadyRunning",
      meta: { extra: { squadId: "sq1", runId: "run-1" } },
    })
    expect(
      squadStartRefusal(
        { reason: "delivery_unsupported" },
        { sessionId: "s1", squadId: "sq1", tInlineErr }
      )
    ).toMatchObject({ code: "squadDispatchFailed" })
  })
})
