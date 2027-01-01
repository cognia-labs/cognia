import { attachWorkflowRenderer } from "@/lib/task-workspace/workflow-channel"
import { useChatStore } from "@/stores/chat/chat-store"
import { makeUserMessage } from "@/lib/chat/sdk-message-adapter"
import { tagEditSibling } from "@/lib/chat/branch-regen"
import { endSpan } from "@cognia/agent-trace/emitter"
import { candidateFromSpan } from "@/lib/logging/transports/eval-online-transport"
import { useCustomModeStore } from "@/stores/agent/custom-mode-store"
import type { SendOptions } from "@cognia/agent-config-types"
import { LOCAL_PERSON_RUN, toolCallExecutionRunId } from "@/lib/execution/acting-authority"
import {
  turnVerificationTarget,
  turnModeUsageRecorder,
  startChatRetrySpan,
  standaloneInputHistory,
  chatResolutionPhase,
  bindDirectToolTurn,
  runChatSend,
  isRemoteWorkspaceTurn,
  pinnedLocalTurnCwd,
  remoteWorkspaceLaneRefusal,
  squadStartRefusal,
  type AgentChatSendContext,
} from "./agent-chat-send"

it("correlates only a fresh local person's window turn with its exact Host execution and attempt", async () => {
  const sessionId = "window-turn-session"
  const sendOptions: SendOptions = {
    turnId: "typed",
    pluginTools: [
      {
        name: "desktop_window_read",
        pluginId: "cognia-automation-builtin",
        description: "read",
        jsonSchema: {},
      },
    ],
  }
  const user = { localAuthorization: LOCAL_PERSON_RUN } as const
  const bind = (
    turnId: string,
    options: Parameters<typeof bindDirectToolTurn>[3],
    replay = false
  ) => bindDirectToolTurn(sessionId, "window-run", { ...sendOptions, turnId }, options, replay)
  await bind("typed", user)
  expect(toolCallExecutionRunId(sessionId, "typed")).toBe("window-run")
  expect(toolCallExecutionRunId(sessionId, "typed", "other-attempt")).toBe("")
  await bind("untrusted", {})
  await bind("retry", user, true)
  await bind("regenerate", { ...user, regenerateBranch: { anchorId: "typed" } })
  await bind("fallback", { ...user, skipUserAppend: true })
  await bind("steer", { ...user, steerDrain: true })
  await bind("shared", { ...user, sharedRequest: { messageId: "row", queueItemId: "q" } })
  for (const turnId of ["untrusted", "retry", "regenerate", "fallback", "steer", "shared"]) {
    expect(toolCallExecutionRunId(sessionId, turnId)).toBe("")
  }
})

it.each([
  ["dispatch_agent", "cognia-dispatch-agent"],
  ["wf_read_graph", "cognia-workflow-ai"],
])("pins %s to the admitted chat run and exact attempt", async (name, pluginId) => {
  const session = "session-" + name
  const opts = {
    turnId: "direct",
    execution: { identity: { runId: "untrusted", attemptId: "a2" } },
    pluginTools: [{ name, pluginId, description: "", jsonSchema: {} }],
  } as SendOptions
  await bindDirectToolTurn(session, "host", opts, { localAuthorization: LOCAL_PERSON_RUN }, false)
  expect(toolCallExecutionRunId(session, "direct", "a2")).toBe("host")
  expect(toolCallExecutionRunId(session, "direct", "a1")).toBe("")
  await bindDirectToolTurn(
    session,
    "host",
    { ...opts, turnId: "replay" },
    { localAuthorization: LOCAL_PERSON_RUN },
    true
  )
  expect(toolCallExecutionRunId(session, "replay", "a2")).toBe("")
})

jest.mock("@/lib/task-workspace/remote-workflow", () => ({ remoteWorkflowSession: jest.fn() }))
it("binds the selected provider only for a fresh authorized graph turn", async () => {
  const workspace = await import("@/lib/task-workspace/remote-workflow")
  const lookup = jest
    .mocked(workspace.remoteWorkflowSession)
    .mockReturnValue({ providerId: "standalone" } as ReturnType<
      typeof workspace.remoteWorkflowSession
    >)
  const session = "provider-specific"
  try {
    for (const [turnId, pluginId, replay] of [
      ["valid", "standalone", false],
      ["wrong", "other", false],
      ["replay", "standalone", true],
    ] as const) {
      await bindDirectToolTurn(
        session,
        "run",
        {
          turnId,
          pluginTools: [{ name: "wf_read_graph", pluginId, description: "", jsonSchema: {} }],
        },
        { localAuthorization: LOCAL_PERSON_RUN },
        replay
      )
      expect(toolCallExecutionRunId(session, turnId)).toBe(turnId === "valid" ? "run" : "")
    }
  } finally {
    lookup.mockReset()
  }
})

it("retains chat accounting for an admitted direct project child without rerouting to a panel", () => {
  expect(
    chatResolutionPhase({
      executionRunId: "child",
      deferred: true,
      localThread: true,
      chatRouting: true,
    })
  ).toEqual({
    deferExecutionRun: true,
    projectThreadPhase: "preflight",
    routerFusionSurface: "chat",
  })
  expect(
    chatResolutionPhase({
      executionRunId: "child",
      deferred: false,
      localThread: true,
      chatRouting: true,
    })
  ).toEqual({
    executionRunId: "child",
    projectThreadPhase: "direct",
    routerFusionSurface: "chat",
  })
  expect(
    chatResolutionPhase({
      executionRunId: "child",
      deferred: false,
      localThread: true,
      chatRouting: false,
    })
  ).not.toHaveProperty("routerFusionSurface")
  expect(
    chatResolutionPhase({
      executionRunId: "normal",
      deferred: true,
      localThread: false,
      chatRouting: true,
    })
  ).toEqual({
    deferExecutionRun: true,
    routerFusionSurface: "chat",
  })
})

describe("standalone request history", () => {
  const question = makeUserMessage("question", "q")
  const reply = { ...makeUserMessage("old answer", "a"), role: "assistant" as const }
  const next = makeUserMessage("next", "next")
  it("regenerates at the selected question without sending the old answer", () => {
    const rows = [question, reply]
    expect(
      standaloneInputHistory(rows, {}, next, {
        skipUserAppend: true,
        regenerateBranch: { anchorId: "q" },
      })
    ).toEqual([question])
    expect(rows).toHaveLength(2)
  })
  it("sends only the selected edit and its own tail", () => {
    const { merged, groupId } = tagEditSibling([question, reply], 0)
    const edit = { ...next, metadata: { branchGroupId: groupId, branchIndex: 1 } }
    expect(standaloneInputHistory([...merged, edit], { [groupId]: edit.id }, edit)).toEqual([edit])
  })
  it("includes transient goal instructions once and never duplicates a drained steer", () => {
    const rows = [question, reply]
    expect(standaloneInputHistory(rows, {}, next, { skipUserAppend: true })).toEqual([
      ...rows,
      next,
    ])
    expect(standaloneInputHistory([...rows, next], {}, next, { steerDrain: true })).toEqual([
      ...rows,
      next,
    ])
  })
})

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
  const attempts = new Map<string, Map<string, number>>()
  const ctx = context({ skillAttemptByTurnRef: { current: attempts } })
  await expect(runChatSend(ctx, "   ", undefined, { sessionId: "chat" })).resolves.toBe(false)
  await expect(runChatSend(ctx, [], undefined, { sessionId: "chat" })).resolves.toBe(false)
  await expect(
    runChatSend(ctx, "", undefined, { sessionId: "chat", throwOnError: true })
  ).rejects.toThrow("empty_chat_turn")
  expect(ctx.refuseCapturedTurn).not.toHaveBeenCalled()
  expect(attempts.size).toBe(0)
})

it("rejects a turn while another surface holds the session's turn", async () => {
  const ctx = context({ refuseCapturedTurn: jest.fn(() => true) })
  await expect(runChatSend(ctx, "hello", undefined, { sessionId: "chat" })).rejects.toThrow(
    "session_turn_busy"
  )
  expect(ctx.refuseCapturedTurn).toHaveBeenCalledWith("chat")
})

it("matches chat retries to their project and actual provider in online evaluation", () => {
  const retry = startChatRetrySpan(
    "session",
    { projectId: "project" },
    { provider: "openai", model: "m" }
  )
  const span = endSpan(retry.spanId)!
  expect(candidateFromSpan(span)).toMatchObject({
    projectId: "project",
    tags: expect.arrayContaining(["surface:chat", "provider:openai"]),
  })
})

it("keeps verification when only the digest failed and binds the final leased directory", () => {
  const selection = { presetId: "standard", orchestration: "verified-fresh-agent" as const }
  const session = { id: "s", composition: selection }
  const opts = { cwd: "/leased", execution: { compositionUnavailable: true } } as SendOptions
  expect(turnVerificationTarget(opts, null, session, "/source")).toEqual({ cwd: "/leased" })
  expect(
    turnVerificationTarget(opts, { ...selection, orchestration: "direct" }, session, "/source")
  ).toBeNull()
  // Official engines that hide a stored composition never resolve it.
  expect(turnVerificationTarget({}, null, session, "/source")).toBeNull()
  const explicit = {
    execution: { composition: { orchestration: "verified-fresh-agent" } },
  } as SendOptions
  expect(turnVerificationTarget(explicit, null, session, "/source")).toEqual({ cwd: "/source" })
})

it("counts the accepted custom mode once per send and skips replay or hidden modes", () => {
  const usage = jest
    .spyOn(useCustomModeStore.getState(), "recordModeUsage")
    .mockImplementation(() => {})
  const opts = {
    execution: { composition: { presetId: "mine", presetSource: "custom" } },
  } as SendOptions
  try {
    const record = turnModeUsageRecorder(opts, false)
    expect(usage).not.toHaveBeenCalled()
    record?.()
    record?.()
    turnModeUsageRecorder(opts, true)?.()
    turnModeUsageRecorder({}, false)?.()
    expect(usage).toHaveBeenCalledTimes(1)
    expect(usage).toHaveBeenCalledWith("mine")
  } finally {
    usage.mockRestore()
  }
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
    // A remote workflow provider never inherits a local folder binding.
    expect(pinnedLocalTurnCwd(local, false, true)).toBeNull()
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

  it("tells a conversation whose row could not be read why its Squad did not start", () => {
    const tInlineErr = ((key: string) =>
      `inline:${key}`) as unknown as AgentChatSendContext["tInlineErr"]
    expect(
      squadStartRefusal(
        { reason: "workspace_unreadable" },
        { sessionId: "s1", squadId: "sq1", tInlineErr }
      )
    ).toMatchObject({
      code: "squadDispatchFailed",
      message: "inline:squadWorkspaceUnreadable",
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

it("accepts native pane bookkeeping locally, scopes IPC to one typed turn and never falls back", async () => {
  const sessionId = "renderer-chat"
  const sent: Record<string, unknown>[] = []
  let receive!: (x: unknown) => void
  let disconnect!: () => void
  attachWorkflowRenderer(
    {
      send(message) {
        sent.push({ ...message })
      },
      listen(fn, close) {
        receive = fn
        disconnect = close
        return jest.fn()
      },
    },
    { sessionId }
  )
  receive({ sessionId, kind: "state", state: "ready", ticket: "t", selected: "one", choices: [] })
  const ctx = {} as Parameters<typeof runChatSend>[0]
  const onInputAccepted = jest.fn()
  const onExecutionRunPrepared = jest.fn()
  const options = {
    sessionId,
    localAuthorization: LOCAL_PERSON_RUN,
    onInputAccepted,
    onExecutionRunPrepared,
    templateRun: null,
    attachmentManifest: [],
  } as const
  expect(
    await runChatSend(ctx, "text", undefined, {
      ...options,
      compositionOverride: {
        presetId: "standard",
        orchestration: "team",
        orchestrationRef: "another",
      },
    })
  ).toBe(false)
  expect(await runChatSend(ctx, "text", undefined, { ...options, skipUserAppend: true })).toBe(
    false
  )
  expect(
    await runChatSend(ctx, "text", undefined, { ...options, localAuthorization: undefined })
  ).toBe(false)
  const pending = runChatSend(ctx, "text", undefined, options)
  await new Promise((resolve) => setTimeout(resolve, 0))
  const frame = sent.at(-1)
  expect(frame).toEqual({
    kind: "turn",
    sessionId,
    squadId: undefined,
    text: "text",
    ticket: "t",
    requestId: expect.any(String),
  })
  receive({ sessionId, kind: "accepted", requestId: "wrong", accepted: true })
  expect(onInputAccepted).not.toHaveBeenCalled()
  receive({ sessionId, kind: "accepted", requestId: frame?.requestId, accepted: true })
  expect(await pending).toBe(true)
  expect(onInputAccepted).toHaveBeenCalledTimes(1)
  expect(onExecutionRunPrepared).not.toHaveBeenCalled()
  disconnect()
  expect(await runChatSend(ctx, "retry", undefined, options)).toBe(false)
  expect(sent.filter((f) => f.kind === "turn")).toHaveLength(1)
})
