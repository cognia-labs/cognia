jest.mock("@/lib/execution/acting-authority", () => ({
  ...jest.requireActual("@/lib/execution/acting-authority"),
  bindToolCallRun: jest.fn(jest.requireActual("@/lib/execution/acting-authority").bindToolCallRun),
}))
import { acceptHostStateChatTurn } from "@/lib/work-submission/host-adapter"
import * as actingAuthority from "@/lib/execution/acting-authority"
/**
 * The Agent RPC HostState dispatcher, in isolation from the ledger.
 *
 * `host-state-service.test.ts` drives the whole service over Dexie. This file
 * pins one gate on the dispatcher itself, with the database mocked away, so
 * the pin holds even while the shared suite's encrypted-store fixture is in
 * flux.
 */

const getSessionMock = jest.fn(async (id: string) => ({
  id,
  title: "t",
  createdAt: 1,
  updatedAt: 1,
}))
jest.mock("@/lib/db/sessions", () => ({
  getSession: (id: string) => getSessionMock(id),
}))

const buildSendOptionsMock = jest.fn(async () => ({ model: "sonnet" }))
const prepareTranscriptRuntimeSendMock = jest.fn(
  async (_sessionId: string, options: unknown) => options
)
jest.mock("@/hooks/chat/agent-chat-send-options", () => ({
  buildSendOptions: (...args: unknown[]) =>
    (buildSendOptionsMock as (...a: unknown[]) => unknown)(...args),
}))
jest.mock("@/lib/chat/transcript/runtime-send", () => ({
  prepareTranscriptRuntimeSend: (...args: unknown[]) =>
    (prepareTranscriptRuntimeSendMock as (...a: unknown[]) => unknown)(...args),
}))

const sendPromptMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  sendPrompt: (...args: unknown[]) => (sendPromptMock as (...a: unknown[]) => unknown)(...args),
}))

const runtimeRefMock = jest.fn((): { kind: string; agentId?: string; configId?: string } => ({
  kind: "builtin",
}))
jest.mock("@/lib/agent/session-runtime-choice", () => ({
  sessionRuntimeRef: () => runtimeRefMock(),
}))

jest.mock("@/lib/work-submission/host-adapter", () => ({
  acceptHostStateChatTurn: jest.fn(async () => null),
  bindHostStateChatTurnContext: jest.fn(async () => false),
  claimHostStateChatTurnForDispatch: jest.fn(async () => "legacy"),
  markHostStateChatTurnStarted: jest.fn(async () => false),
  hostStateRunId: (actionId: string) => `hoststate:${actionId}`,
}))

jest.mock("@/lib/db/schema", () => ({ getDb: () => ({}) }))

import { createAgentRpcHostStateDispatcher } from "./host-state-service"
import { __resetOwnerTurnLinesForTesting, type OwnerTurnLineDeps } from "./host-state-turn-line"
import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"

/** A conversation with nothing running; each turn ends as soon as it starts. */
const idleLine = (): OwnerTurnLineDeps => ({
  turnRunning: async () => false,
  watchTurnEnds: async (_sessionId, onEnd) => {
    queueMicrotask(onEnd)
    return () => undefined
  },
})

const dispatcher = (deps: Parameters<typeof createAgentRpcHostStateDispatcher>[0] = {}) =>
  createAgentRpcHostStateDispatcher({ ownerTurnLine: idleLine, ...deps })

function enqueue(sessionId: string) {
  return {
    accountId: "acct",
    targetId: "target",
    actionId: "action-1",
    sessionId,
    action: { kind: "message.enqueue", messageId: "m-1", text: "hi", attachments: [] },
  } as never
}

beforeEach(() => {
  __resetOwnerTurnLinesForTesting()
  buildSendOptionsMock.mockClear()
  prepareTranscriptRuntimeSendMock.mockClear()
  sendPromptMock.mockClear()
  runtimeRefMock.mockReturnValue({ kind: "builtin" })
})

it("dispatches a built-in session through buildSendOptions and sendPrompt", async () => {
  await dispatcher()(enqueue("s-builtin"))
  expect(buildSendOptionsMock).toHaveBeenCalledTimes(1)
  expect(prepareTranscriptRuntimeSendMock).toHaveBeenCalledWith(
    "s-builtin",
    { model: "sonnet" },
    { currentMessageId: "m-1" }
  )
  expect(sendPromptMock).toHaveBeenCalledWith(
    "s-builtin",
    "hi",
    { model: "sonnet" },
    { commandId: "action-1", transcriptRuntime: "prepared" }
  )
})

it("refuses a session whose runtime pick is an external agent before building options", async () => {
  // The chat controller checks `runtimeRefForSession(...).kind === "builtin"`
  // before it enqueues. An attached client does not run the controller, so
  // the dispatcher must apply the same gate: otherwise `buildSendOptions`
  // stamps the host's composer runtime (Codex here) onto `agent_send`, and the
  // sidecar's dispatcher throws on `runtimeAdapter: "external"`.
  runtimeRefMock.mockReturnValue({ kind: "external", agentId: "codex" })
  await expect(dispatcher()(enqueue("s-external"))).rejects.toThrow(
    "host_state_runtime_not_builtin:external"
  )
  expect(buildSendOptionsMock).not.toHaveBeenCalled()
  expect(prepareTranscriptRuntimeSendMock).not.toHaveBeenCalled()
  expect(sendPromptMock).not.toHaveBeenCalled()
})

it("refuses a host-owned (remote) runtime pick the same way", async () => {
  runtimeRefMock.mockReturnValue({ kind: "host", configId: "cfg-1" })
  await expect(dispatcher()(enqueue("s-host"))).rejects.toThrow(
    "host_state_runtime_not_builtin:host"
  )
  expect(prepareTranscriptRuntimeSendMock).not.toHaveBeenCalled()
  expect(sendPromptMock).not.toHaveBeenCalled()
})

it("pins HostState assistant persistence to the exact accepted Host run", async () => {
  jest.mocked(acceptHostStateChatTurn).mockResolvedValueOnce({
    runId: "hoststate:action-1",
    turnId: "hoststate:action-1",
    submissionId: "work:1",
  } as never)
  const binding = jest.mocked(actingAuthority.bindToolCallRun).mockClear()
  try {
    await dispatcher()(enqueue("s-marked"))
    expect(binding).toHaveBeenCalledWith("s-marked", "hoststate:action-1", "hoststate:action-1")
  } finally {
    binding.mockClear()
  }
})

describe("the owner's rail keeps one turn per conversation (F05)", () => {
  /** A turn the Host records as running until the test ends it. */
  function runningConversation() {
    let running = true
    const ends = new Set<() => void>()
    const line: OwnerTurnLineDeps = {
      turnRunning: async () => running,
      watchTurnEnds: async (_sessionId, onEnd) => {
        ends.add(onEnd)
        return () => ends.delete(onEnd)
      },
      pollMs: 1,
    }
    return {
      line,
      endTurn: () => {
        running = false
        for (const end of [...ends]) end()
      },
    }
  }
  const until = async (check: () => boolean) => {
    for (let tries = 0; tries < 100 && !check(); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
  }

  it("holds a send that finds a turn running and starts it as its own turn once that ends", async () => {
    const chat = runningConversation()
    const projected: AgentEventEnvelope[] = []
    await dispatcher({
      ownerTurnLine: () => chat.line,
      projectRuntimeEnvelope: async (envelope) => {
        projected.push(envelope)
      },
    })(enqueue("s-busy"))
    // Accepted for later; the running turn is left alone.
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(projected.map((envelope) => envelope.event)).toEqual([
      expect.objectContaining({ kind: "queue", phase: "accepted", queueId: "action-1" }),
    ])
    expect(projected[0]).toMatchObject({ hostRef: "host-owner", sessionId: "s-busy" })

    chat.endTurn()
    await until(() => sendPromptMock.mock.calls.length > 0)
    expect(sendPromptMock).toHaveBeenCalledWith(
      "s-busy",
      "hi",
      { model: "sonnet" },
      { commandId: "action-1", transcriptRuntime: "prepared" }
    )
    expect(projected.map((envelope) => envelope.event)).toEqual([
      expect.objectContaining({ phase: "accepted" }),
      expect.objectContaining({ kind: "queue", phase: "delivered", queueId: "action-1" }),
    ])
  })

  it("drops a held send its turn could not start, with the reason", async () => {
    const chat = runningConversation()
    const projected: AgentEventEnvelope[] = []
    sendPromptMock.mockRejectedValueOnce(Object.assign(new Error("refused"), { code: "boom" }))
    await dispatcher({
      ownerTurnLine: () => chat.line,
      projectRuntimeEnvelope: async (envelope) => {
        projected.push(envelope)
      },
    })(enqueue("s-refused"))
    chat.endTurn()
    await until(() => projected.length >= 3)
    expect(projected.map((envelope) => envelope.event)).toEqual([
      expect.objectContaining({ phase: "accepted" }),
      expect.objectContaining({ phase: "delivered" }),
      expect.objectContaining({ kind: "queue", phase: "dropped", reason: "boom" }),
    ])
  })

  it("sends at once, with no queue events, when nothing runs", async () => {
    const projected: AgentEventEnvelope[] = []
    await dispatcher({
      projectRuntimeEnvelope: async (envelope) => {
        projected.push(envelope)
      },
    })(enqueue("s-idle"))
    expect(sendPromptMock).toHaveBeenCalledTimes(1)
    expect(projected).toEqual([])
  })
})
