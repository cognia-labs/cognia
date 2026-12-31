/** @jest-environment node */
import type { AppSettings, ChatSession, SendOptions } from "@cognia/agent-config-types"
import type { ExternalAgentResult } from "@cognia/plugin-contract/types/agent/external-agent"
import type { UnattendedPark } from "@/lib/ai/agent/execution/permissions/unattended-park"
import { __resetSteerForTesting, steerRun } from "@/lib/execution/steer"
import { enterLiveVoiceCall } from "@/lib/runtime/live-voice-call"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import type { AgentSend } from "./agent-send"

const executeMock = jest.fn()
const manager = {
  steerSession: jest.fn(),
  supportsSteering: jest.fn(() => true),
  getAgent: jest.fn(),
  getAgentCapabilityProfile: jest.fn(() => undefined),
  respondToPermission: jest.fn(),
  respondToElicitation: jest.fn(),
  resolveConversationSessionId: jest.fn((): string | null => null),
  closeSession: jest.fn(),
  cancel: jest.fn(),
}
jest.mock("@/lib/ai/agent/external/manager", () => ({
  executeOnExternalAgent: (...args: unknown[]) => executeMock(...args),
  getExternalAgentManager: () => manager,
}))
const releaseTools = jest.fn(async () => undefined)
const startTools = jest.fn()
const toolProfile = jest.fn()
jest.mock("@/lib/ai/agent/external/runtimes/remote/conversation-tools", () => ({
  startTurnTools: (...args: unknown[]) => startTools(...args),
  toolTakingProfile: (...args: unknown[]) => toolProfile(...args),
}))
const reviewMock = jest.fn()
jest.mock("@/lib/ai/agent/execution/permissions/session-review", () => ({
  reviewSessionTool: (...args: unknown[]) => reviewMock(...args),
}))
const readyMock = jest.fn()
jest.mock("@/lib/agent/ensure-external-agent-ready", () => ({
  ensureExternalAgentReady: (...args: unknown[]) => readyMock(...args),
}))
jest.mock("@/stores/agent/external-agent-store", () => ({
  useExternalAgentStore: { getState: () => ({ agents: { codex: {} } }) },
}))
const settingsMock = jest.fn()
jest.mock("@/lib/db/settings", () => ({ getSettings: () => settingsMock() }))
const writeMessageMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/chat/upsert-message", () => ({
  upsertConversationMessage: (...args: unknown[]) => writeMessageMock(...args),
}))
const keepConversationMock = jest.fn(async (..._args: unknown[]) => undefined)
const bookUsageMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/ai/agent/external/session/unattended-turn", () => ({
  ...jest.requireActual<object>("@/lib/ai/agent/external/session/unattended-turn"),
  keepExternalConversation: (...args: unknown[]) => keepConversationMock(...args),
  bookExternalTurnUsage: (...args: unknown[]) => bookUsageMock(...args),
}))
const captureMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/execution/sources/agent-turn", () => ({
  AgentRunEventProducer: jest.fn(() => ({ onCaptureEvent: captureMock })),
}))

import { runExternalAttempt, type ExternalAttemptInput } from "./external-attempt"

type Options = {
  onEvent(event: object): void
  onExecutorStopped(): void
  completePrompt(prompt: string, session: { continued: boolean }): Promise<string>
  signal: AbortSignal
} & Record<string, unknown>

const settle = jest.fn(async (..._args: unknown[]) => undefined)
const parkMock = jest.fn()
const finishPark = jest.fn(async (..._args: unknown[]) => undefined)
/** What the conversation's chat would send. */
let resolved: Partial<SendOptions>
const resolveOptions = jest.fn(async (..._args: unknown[]) => resolved as SendOptions)

const answered = (patch: Partial<ExternalAgentResult> = {}) =>
  ({
    success: true,
    sessionId: "native-1",
    finalResponse: "All done",
    messages: [],
    steps: [],
    toolCalls: [],
    duration: 5,
    ...patch,
  }) as ExternalAgentResult

function makeSend(): AgentSend {
  let sent = false
  return {
    get sent() {
      return sent
    },
    begin: jest.fn(async () => {
      sent = true
    }),
    withdraw: jest.fn(() => {
      sent = false
    }),
    untilSent: (run) => run(1),
    keep: async () => undefined,
    finish: (step) => step(),
  }
}

function run(patch: Partial<ExternalAttemptInput> = {}, session: Partial<ChatSession> = {}) {
  return runExternalAttempt({
    task: { id: "t", name: "Fix it", type: "agent", config: {} } as ScheduledTask,
    execution: { id: "e" } as TaskExecution,
    project: null,
    session: { id: "chat-1", ...session } as ChatSession,
    agentId: "codex",
    prompt: { whole: "Fix the header", next: "Fix the header" },
    runId: "run-1",
    send: makeSend(),
    signal: new AbortController().signal,
    park: {
      park: parkMock,
      finish: finishPark,
      runId: () => "run-1",
    } as unknown as UnattendedPark,
    resolveOptions,
    leaseWorkspace: async () => ({ lease: { primaryAlias: "/copy", settle } }),
    ...patch,
  })
}

const options = (call = 0) => executeMock.mock.calls[call]![1] as Options
/** What the agent is told, by whether it still has the conversation. */
const told = (continued: boolean, call = 0) =>
  options(call).completePrompt(executeMock.mock.calls[call]![0] as string, { continued })
const settled = () => new Promise((done) => setTimeout(done, 0))

/** The agent asks to run something while it works. */
const asks = (request: object) =>
  executeMock.mockImplementation(async (_prompt, given: Options) => {
    given.onEvent({
      type: "permission_request",
      sessionId: "native-1",
      request: { id: "p1", options: [], ...request },
    })
    await settled()
    return answered()
  })
const command = (over: object = {}) => ({
  kind: "execute",
  title: "Run a command",
  toolInfo: { id: "p1", name: "shell" },
  rawInput: { command: ["npm", "test"], cwd: "/copy/web" },
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  __resetSteerForTesting()
  resolved = { permissionMode: "default" } as Partial<SendOptions>
  readyMock.mockResolvedValue({ ok: true, alreadyConnected: true })
  settingsMock.mockResolvedValue({})
  reviewMock.mockResolvedValue(null)
  toolProfile.mockReturnValue(null)
  startTools.mockResolvedValue({
    mcpServers: [{ type: "http", name: "cognia-tools", url: "http://127.0.0.1:1", headers: [] }],
    changed: false,
    release: releaseTools,
  })
  manager.supportsSteering.mockReturnValue(true)
  manager.resolveConversationSessionId.mockReturnValue(null)
  manager.respondToPermission.mockResolvedValue(undefined)
  manager.respondToElicitation.mockResolvedValue(undefined)
  manager.cancel.mockResolvedValue(undefined)
  manager.getAgent.mockReturnValue({
    config: { protocol: "codex-app-server" },
    capabilities: undefined,
  })
  executeMock.mockResolvedValue(answered())
})

it("runs the agent in the attempt's folder and conversation, and keeps what was said", async () => {
  const onModel = jest.fn(async () => undefined)
  const result = await run(
    { onModel },
    { externalAgentModels: { codex: { kind: "native", modelId: "gpt-x" } }, effort: "high" }
  )
  expect(result).toMatchObject({
    success: true,
    output: { sessionId: "chat-1", text: "All done", turnOutcome: { kind: "completed" } },
  })
  await expect(told(true)).resolves.toBe("Fix the header")
  expect(options()).toMatchObject({
    agentId: "codex",
    workingDirectory: "/copy",
    model: "gpt-x",
    reasoningEffort: "high",
  })
  expect(onModel).toHaveBeenCalledWith("gpt-x")
  expect(writeMessageMock.mock.calls.map(([, row]) => (row as { role: string }).role)).toEqual([
    "user",
    "assistant",
  ])
  expect(keepConversationMock).toHaveBeenCalledWith("chat-1", "codex", "native-1")
  expect(settle).toHaveBeenCalledWith("ready", expect.any(Promise))
})

it("goes on in the agent's own conversation", async () => {
  await run({}, {
    engineSession: { engine: "external", agentId: "codex", nativeId: "native-0" },
  } as unknown as Partial<ChatSession>)
  expect(options().sessionId).toBe("native-0")
})

it("tells an agent that starts over the whole task, and what it came from", async () => {
  const branchSeed = { kind: "transcript" as const, content: "User: the header is wrong" }
  await run(
    { prompt: { whole: "Fix the header", next: "Go on where you stopped" } },
    { branchSeed }
  )
  await expect(told(true)).resolves.toBe("Go on where you stopped")
  await expect(told(false)).resolves.toMatch(/^Context.*the header is wrong.*Fix the header$/s)
})

describe("what the chat would send", () => {
  it("reaches the agent: instructions, tools, folders and environment", async () => {
    toolProfile.mockReturnValue({ effective: {} })
    startTools.mockResolvedValue({
      mcpServers: [{ name: "cognia-tools" }, { name: "github" }],
      sandboxToolHostLeaseId: "lease-1",
      changed: false,
      release: releaseTools,
    })
    resolved = {
      permissionMode: "default",
      systemPrompt: "You are the reviewer",
      appendSystemPrompt: "Answer in Chinese",
      allowedTools: ["Read"],
      additionalDirectories: ["/copy-2"],
      env: { TOKEN_FILE: "/t" },
      contentSafety: { mode: "strict" },
    } as unknown as Partial<SendOptions>
    const settings = { theme: "dark" } as unknown as AppSettings
    settingsMock.mockResolvedValue(settings)
    await run({}, { engineMode: "pure" } as Partial<ChatSession>)

    expect(resolveOptions).toHaveBeenCalledWith(
      expect.objectContaining({ lease: expect.objectContaining({ primaryAlias: "/copy" }) }),
      { official: true, takesTools: true },
      settings
    )
    expect(startTools).toHaveBeenCalledWith(
      expect.objectContaining({ chatSessionId: "chat-1", executionRunId: "run-1", resolved })
    )
    expect(options()).toMatchObject({
      systemPrompt: "You are the reviewer\n\nAnswer in Chinese",
      threadTurn: { engineMode: "pure" },
      allowedTools: ["Read"],
      contentSafety: { mode: "strict" },
      context: {
        custom: {
          chatSessionId: "chat-1",
          additionalDirectories: ["/copy-2"],
          mcpServers: [{ name: "cognia-tools" }, { name: "github" }],
          layeredEnv: { TOKEN_FILE: "/t" },
          sandboxToolHostLeaseIds: ["lease-1"],
        },
      },
    })
    expect(releaseTools).toHaveBeenCalled()
  })

  it("starts the agent's session again when the address of its tools changed", async () => {
    toolProfile.mockReturnValue({ effective: {} })
    startTools.mockResolvedValue({ mcpServers: [], changed: true, release: releaseTools })
    manager.resolveConversationSessionId.mockReturnValue("native-0")
    await run()
    expect(manager.closeSession).toHaveBeenCalledWith("codex", "native-0")
  })

  it("hands the tool servers straight to an agent Cognia offers no tools", async () => {
    resolved = {
      mcpServers: { files: { type: "stdio", command: "files-mcp" } },
    } as unknown as Partial<SendOptions>
    await run()
    expect(startTools).not.toHaveBeenCalled()
    expect(options()).toMatchObject({
      context: { custom: { mcpServers: [expect.objectContaining({ name: "files" })] } },
    })
  })

  it("sends nothing when it cannot be worked out", async () => {
    resolveOptions.mockRejectedValueOnce(new Error("the knowledge base is gone"))
    await expect(run()).resolves.toEqual({ success: false, error: "the knowledge base is gone" })
    expect(executeMock).not.toHaveBeenCalled()
    expect(settle).toHaveBeenCalledWith("failed", expect.any(Promise))
  })
})

describe("how far the agent may go", () => {
  it.each([
    ["the chat's own mode", "acceptEdits", {}, "acceptEdits"],
    ["asking, where the chat lets the automatic review decide", "auto", {}, "default"],
    [
      "no further than edits, where messages to others need a person",
      "bypassPermissions",
      { agentPermissions: { outboundAuthorizationByCategory: { github: "enforce" } } },
      "acceptEdits",
    ],
  ])("is %s", async (_what, permissionMode, settings, expected) => {
    resolved = { permissionMode } as Partial<SendOptions>
    settingsMock.mockResolvedValue(settings)
    await run()
    expect(options()).toMatchObject({
      permissionMode: expected,
      permissionCeiling: { permissionMode: expected },
    })
  })

  it("is left to an agent that cannot be told", async () => {
    manager.getAgent.mockReturnValue({ config: { protocol: "a2a" }, capabilities: undefined })
    await expect(run()).resolves.toMatchObject({ success: true })
    expect(options()).not.toHaveProperty("permissionCeiling")
  })
})

it("leaves the time limit to the Scheduler, whose clock waits with a person", async () => {
  await run({
    task: { id: "t", name: "Fix it", type: "agent", config: { timeout: 60_000 } } as ScheduledTask,
  })
  expect(options().timeout).toBe(2_147_483_647)
})

it("says so when the agent is not there, and sends nothing", async () => {
  readyMock.mockResolvedValue({ ok: false, reason: "unknown-agent" })
  await expect(run()).resolves.toMatchObject({
    success: false,
    retryable: false,
    error: expect.stringContaining("not connected"),
  })
  expect(executeMock).not.toHaveBeenCalled()
  expect(settle).toHaveBeenCalledWith("failed", expect.any(Promise))
})

it("does not start without its folder", async () => {
  await expect(run({ leaseWorkspace: async () => ({ error: "no folder" }) })).resolves.toEqual({
    success: false,
    error: "no folder",
  })
  expect(executeMock).not.toHaveBeenCalled()
})

describe("what the agent asks", () => {
  const response = () => manager.respondToPermission.mock.calls[0]!
  const options = [
    { optionId: "yes", kind: "allow_once", name: "Allow" },
    { optionId: "no", kind: "reject_once", name: "Deny" },
  ]

  it("waits for a person, who sees the command and its folder", async () => {
    parkMock.mockResolvedValue({ kind: "approved", decision: { decision: "allow" } })
    asks(command({ options }))
    await expect(run()).resolves.toMatchObject({ success: true })
    expect(parkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "chat-1",
        toolName: "Bash",
        input: { command: "npm test", cwd: "/copy/web" },
      })
    )
    expect(response()).toEqual([
      "codex",
      "native-1",
      { requestId: "p1", granted: true, optionId: "yes" },
    ])
    expect(reviewMock).not.toHaveBeenCalled()
  })

  it("is answered as in the chat while the person is on the call", async () => {
    const hangUp = enterLiveVoiceCall("chat-0")
    try {
      reviewMock.mockResolvedValue({ decision: "allow", source: "rule", reason: "a test run" })
      asks(command({ options }))
      await run({ callChatId: "chat-0" })
      expect(response()[2]).toMatchObject({ granted: true })
      expect(parkMock).not.toHaveBeenCalled()

      // Only the agent's own words about what it wants to do.
      manager.respondToPermission.mockClear()
      parkMock.mockResolvedValue({ kind: "denied", message: "not that one" })
      asks(command({ options, rawInput: {}, inputPreview: { command: "npm test" } }))
      await run({ callChatId: "chat-0" })
      expect(parkMock).toHaveBeenCalledWith(
        expect.objectContaining({ input: { command: "npm test" } })
      )
      expect(response()[2]).toMatchObject({
        granted: false,
        optionId: "no",
        reason: expect.stringContaining("not that one"),
      })
    } finally {
      hangUp()
    }
  })

  it("is not asked twice for Cognia's own tools, which ask for themselves", async () => {
    asks(command({ toolInfo: { id: "p1", name: "mcp__cognia-tools__read" } }))
    await run()
    expect(response()[2]).toMatchObject({ granted: true })
    expect(parkMock).not.toHaveBeenCalled()
  })

  it("needs a person when nobody answered, and is closed with the turn", async () => {
    parkMock.mockResolvedValue({ kind: "expired" })
    asks(command())
    await expect(run()).resolves.toMatchObject({
      success: false,
      terminalReason: "needs-approval",
    })
    expect(finishPark).toHaveBeenCalledWith("failed", expect.any(String))
  })

  it("ends a turn that would wait for an answer it did not take", async () => {
    parkMock.mockResolvedValue({ kind: "approved", decision: { decision: "allow" } })
    manager.respondToPermission.mockRejectedValue(new Error("connection lost"))
    asks(command())
    await run()
    expect(manager.cancel).toHaveBeenCalledWith("codex", "native-1")
  })

  it.each([
    [
      "a form",
      { type: "elicitation_request", request: { id: "q1", message: "Which branch?" } },
      () => manager.respondToElicitation,
      ["codex", { requestId: "q1", action: "decline" }, "native-1"],
    ],
    [
      "a question instead of a permission",
      {
        type: "permission_request",
        request: {
          id: "q1",
          options: [],
          metadata: { codexUserInput: { questions: [{ id: "b", question: "Which branch?" }] } },
        },
      },
      () => manager.respondToPermission,
      ["codex", "native-1", expect.objectContaining({ requestId: "q1", granted: false })],
    ],
    [
      "a question it goes on without",
      { type: "async_questions", requestId: "q1", questions: [{ title: "Which branch?" }] },
      () => manager.respondToPermission,
      ["codex", "native-1", expect.objectContaining({ requestId: "q1", granted: false })],
    ],
  ])("is turned down at once and told to the person: %s", async (_what, event, answer, sent) => {
    executeMock.mockImplementation(async (_prompt, given: Options) => {
      given.onEvent({ sessionId: "native-1", ...event })
      await settled()
      return answered()
    })
    await expect(run()).resolves.toMatchObject({
      success: false,
      terminalReason: "needs-approval",
      error: expect.stringContaining("Which branch?"),
      output: { text: "All done" },
    })
    expect(answer()).toHaveBeenCalledWith(...sent)
    expect(parkMock).not.toHaveBeenCalled()
  })

  it("is told to the person also when one of Cognia's tools asks", async () => {
    toolProfile.mockReturnValue({ effective: {} })
    executeMock.mockImplementation(async () => {
      const { askUser } = startTools.mock.calls[0]![0] as {
        askUser(question: object): Promise<unknown>
      }
      await expect(askUser({ question: "Which branch?" })).resolves.toMatchObject({
        cancelled: true,
      })
      return answered()
    })
    await expect(run()).resolves.toMatchObject({
      terminalReason: "needs-approval",
      error: expect.stringContaining("Which branch?"),
    })
  })
})

describe("something said while it works", () => {
  const say = () =>
    steerRun({ target: { sessionId: "chat-1" }, origin: "person", content: "Use blue" })

  it("reaches the agent's turn", async () => {
    let outcome: unknown
    executeMock.mockImplementation(async (_prompt, given: Options) => {
      given.onEvent({ type: "session_start", sessionId: "native-1" })
      outcome = await say()
      return answered()
    })
    await run()
    expect(manager.steerSession).toHaveBeenCalledWith("codex", "native-1", "Use blue")
    expect(outcome).toMatchObject({ status: "delivered" })
  })

  it("is refused by an agent that does not take it", async () => {
    manager.supportsSteering.mockReturnValue(false)
    let outcome: unknown
    executeMock.mockImplementation(async () => {
      outcome = await say()
      return answered()
    })
    await run()
    expect(outcome).toEqual({ status: "degraded", reason: "provider_unsupported" })
    expect(manager.steerSession).not.toHaveBeenCalled()
  })
})

describe("a stop", () => {
  it("answers once the agent has ended", async () => {
    const controller = new AbortController()
    executeMock.mockImplementation(async (_prompt, given: Options) => {
      controller.abort("cancelled")
      given.onExecutorStopped()
      throw new Error("aborted")
    })
    const result = await run({ signal: controller.signal })
    expect(result).toEqual({
      success: false,
      error: "The agent was stopped",
      output: { sessionId: "chat-1" },
    })
    expect(settle).toHaveBeenCalledWith("cancelled", expect.any(Promise))
  })

  it("says when nobody knows whether it ended", async () => {
    jest.useFakeTimers()
    try {
      const controller = new AbortController()
      executeMock.mockImplementation(async () => {
        controller.abort("cancelled")
        throw new Error("aborted")
      })
      const pending = run({ signal: controller.signal })
      await jest.advanceTimersByTimeAsync(60_000)
      await expect(pending).resolves.toMatchObject({ output: { stopUnconfirmed: true } })
    } finally {
      jest.useRealTimers()
    }
  })
})

it("does not call a cut-off answer finished", async () => {
  executeMock.mockResolvedValue(answered({ stopReason: "max_tokens" }))
  await expect(run()).resolves.toMatchObject({
    output: { turnOutcome: { kind: "incomplete", reason: "max_tokens" } },
  })
})

describe("a turn that breaks off", () => {
  const breaksOff = (failure: Error, before?: (given: Options) => void) =>
    executeMock.mockImplementation(async (_prompt, given: Options) => {
      before?.(given)
      throw failure
    })
  const works = (given: Options) => {
    given.onEvent({ type: "session_start", sessionId: "native-1" })
    given.onEvent({ type: "tool_use_start", sessionId: "native-1", toolUseId: "t" })
  }

  it("is never sent again once the agent took it, and goes on where it was", async () => {
    breaksOff(new Error("process exited"), works)
    const send = makeSend()
    await expect(run({ send })).resolves.toMatchObject({
      success: false,
      terminalReason: "delivery-uncertain",
    })
    expect(send.withdraw).not.toHaveBeenCalled()
    expect(keepConversationMock).toHaveBeenCalledWith("chat-1", "codex", "native-1")
  })

  it("may be tried again when the agent never took it", async () => {
    breaksOff(new Error("could not start"), (given) =>
      given.onEvent({ type: "session_start", sessionId: "native-1" })
    )
    const send = makeSend()
    const result = await run({ send })
    expect(result).toEqual({ success: false, error: "could not start" })
    expect(send.sent).toBe(false)
    // The agent's session knows nothing of the task.
    expect(keepConversationMock).not.toHaveBeenCalled()

    executeMock.mockReset().mockResolvedValue(answered({ success: false, error: "not signed in" }))
    const refused = makeSend()
    await expect(run({ send: refused })).resolves.toMatchObject({ error: "not signed in" })
    expect(refused.sent).toBe(false)
  })

  it("is not known to have been left alone when the agent did not say", async () => {
    breaksOff(Object.assign(new Error("timed out"), { deliveryUncertain: true }))
    const send = makeSend()
    await expect(run({ send })).resolves.toMatchObject({ terminalReason: "delivery-uncertain" })
    expect(send.sent).toBe(true)
  })
})
