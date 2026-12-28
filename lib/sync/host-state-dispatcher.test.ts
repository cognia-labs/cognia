jest.mock("@/lib/execution/acting-authority", () => ({
  ...jest.requireActual("@/lib/execution/acting-authority"),
  bindToolCallRun: jest.fn(jest.requireActual("@/lib/execution/acting-authority").bindToolCallRun),
}))
import {
  acceptHostStateChatTurn,
  claimHostStateChatTurnForDispatch,
} from "@/lib/work-submission/host-adapter"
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

// Like the real one, it sends nothing for a turn that was ended before.
const sendPromptMock = jest.fn(async (...args: unknown[]): Promise<void> => {
  ;(args[3] as { signal?: AbortSignal } | undefined)?.signal?.throwIfAborted()
  dispatched.push(args[0] as string)
})
const dispatched: string[] = []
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
// A context that names an environment has it; the choice itself is covered in
// `lib/db/project-environments.test.ts`.
jest.mock("@/lib/db/project-environments", () => ({
  contextEnvironment: async (context?: { environment?: unknown }) => ({
    kind: context?.environment ? "environment" : "none",
  }),
}))

const settleChatTurnMock = jest.fn(async (..._args: unknown[]) => true)
jest.mock("@/lib/work-submission/chat-adapter", () => ({
  settleChatTurn: (...args: unknown[]) => settleChatTurnMock(...args),
}))

const leaseLost: Array<() => void> = []
jest.mock("@/lib/work-submission/lease-heartbeat", () => ({
  startWorkSubmissionLeaseHeartbeat: (
    _submissionId: string,
    _owner: string,
    deps: { onLeaseLost: () => void }
  ) => {
    leaseLost.push(deps.onLeaseLost)
    return () => undefined
  },
}))

const headlessMock = jest.fn(() => false)
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isHeadlessHost: () => headlessMock(),
}))

import { createAgentRpcHostStateDispatcher } from "./host-state-service"
import { __resetOwnerTurnLinesForTesting, type OwnerTurnLineDeps } from "./host-state-turn-line"
import { stopPairedTurnAdmissions } from "@/lib/work-submission/paired-turn-admissions"
import type { EnvironmentChoice } from "@cognia/plugin-contract/types/project-environment"
import type {
  HostTurnSetupInput,
  HostTurnSetupResult,
} from "@/lib/project-environment/host-turn-setup"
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
  settleChatTurnMock.mockClear()
  dispatched.length = 0
  leaseLost.length = 0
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
    { commandId: "action-1", transcriptRuntime: "prepared", signal: expect.any(AbortSignal) }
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
      { commandId: "action-1", transcriptRuntime: "prepared", signal: expect.any(AbortSignal) }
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

describe("the setup of the Host's own environment", () => {
  const contextOf = (environment?: EnvironmentChoice) => ({
    location: "local",
    projectId: "p1",
    projectRoot: "/repo",
    ...(environment ? { environment } : {}),
    taskWorkspace: { taskId: "t", workspaceKey: "k" },
  })
  const inEnvironment = (id: string) =>
    getSessionMock.mockResolvedValueOnce({
      id,
      title: "t",
      createdAt: 1,
      updatedAt: 1,
      executionContext: contextOf({ kind: "environment", environmentId: "env-1" }),
    } as never)
  const settled = () => new Promise((resolve) => setTimeout(resolve, 10))

  /** A dispatcher whose setup ends when the test says so. */
  function withSetup() {
    const projected: AgentEventEnvelope[] = []
    let end: (result: HostTurnSetupResult) => void = () => {}
    const setUpEnvironment = jest.fn(
      (_input: HostTurnSetupInput) =>
        new Promise<HostTurnSetupResult>((resolve) => {
          end = resolve
        })
    )
    return {
      projected,
      setUpEnvironment,
      endSetup: (result: HostTurnSetupResult) => end(result),
      phases: () =>
        projected.map(({ event }) =>
          event.kind === "queue"
            ? [event.phase, event.reason].filter(Boolean).join(":")
            : event.kind
        ),
      dispatch: dispatcher({
        setUpEnvironment,
        projectRuntimeEnvelope: async (envelope) => {
          projected.push(envelope)
        },
      }),
    }
  }

  it("runs it before the turn, without holding up the device's request", async () => {
    const host = withSetup()
    inEnvironment("s-env")
    buildSendOptionsMock.mockResolvedValueOnce({ model: "sonnet", cwd: "/repo/wt" } as never)
    await host.dispatch(enqueue("s-env"))
    await settled()
    expect(host.phases()).toEqual(["accepted"])
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(host.setUpEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({ id: "s-env" }),
        executionRoot: "/repo/wt",
        owner: true,
      })
    )

    host.endSetup({ ok: true })
    await settled()
    expect(sendPromptMock).toHaveBeenCalledTimes(1)
    expect(host.phases()).toEqual(["accepted", "delivered"])
  })

  it("does not start the turn when it fails, and tells the device why", async () => {
    const host = withSetup()
    inEnvironment("s-fail")
    await host.dispatch(enqueue("s-fail"))
    await settled()
    host.endSetup({ ok: false, code: "environment_setup_failed", message: "exited with code 1" })
    await settled()
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(host.phases()).toEqual(["accepted", "dropped:environment_setup_failed"])
    expect(settleChatTurnMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: "failed", errorCode: "environment_setup_failed" })
    )
  })

  it("is ended by a Stop, and the turn never starts", async () => {
    const host = withSetup()
    inEnvironment("s-stop")
    await host.dispatch(enqueue("s-stop"))
    await settled()
    expect(stopPairedTurnAdmissions({ sessionId: "another" })).toBe(false)
    expect(stopPairedTurnAdmissions({ sessionId: "s-stop" })).toBe(true)
    expect(host.setUpEnvironment.mock.calls[0]?.[0].signal?.aborted).toBe(true)
    // The setup may still report success if it had just ended.
    host.endSetup({ ok: true })
    await settled()
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(host.phases()).toEqual(["accepted", "dropped:turn_stopped"])
    expect(settleChatTurnMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: "cancelled", errorCode: "turn_stopped" })
    )
    expect(stopPairedTurnAdmissions({ sessionId: "s-stop" })).toBe(false)
  })

  it("is not asked for without an environment or without tools", async () => {
    const host = withSetup()
    getSessionMock.mockResolvedValueOnce({
      id: "s-none",
      title: "t",
      createdAt: 1,
      updatedAt: 1,
      executionContext: contextOf(),
    } as never)
    await host.dispatch(enqueue("s-none"))

    inEnvironment("s-tool-less")
    buildSendOptionsMock.mockResolvedValueOnce({ model: "sonnet", toolSurface: "none" } as never)
    await host.dispatch(enqueue("s-tool-less"))
    expect(host.setUpEnvironment).not.toHaveBeenCalled()
    expect(sendPromptMock).toHaveBeenCalledTimes(2)
    expect(host.projected).toEqual([])
  })

  it("runs on an always-on Host too, which owns the environments of its workspaces", async () => {
    const host = withSetup()
    headlessMock.mockReturnValue(true)
    try {
      inEnvironment("s-always-on")
      await host.dispatch(enqueue("s-always-on"))
      await settled()
      expect(host.setUpEnvironment).toHaveBeenCalledTimes(1)
      host.endSetup({ ok: true })
      await settled()
      expect(sendPromptMock).toHaveBeenCalledTimes(1)
    } finally {
      headlessMock.mockReturnValue(false)
    }
  })
})

describe("ending a turn before the runtime has it", () => {
  const settled = () => new Promise((resolve) => setTimeout(resolve, 10))
  const inEnvironment = (id: string) =>
    getSessionMock.mockResolvedValueOnce({
      id,
      title: "t",
      createdAt: 1,
      updatedAt: 1,
      executionContext: {
        location: "local",
        projectId: "p1",
        projectRoot: "/repo",
        environment: { kind: "environment", environmentId: "env-1" },
        taskWorkspace: { taskId: "t", workspaceKey: "k" },
      },
    } as never)
  /** The turn's submission is held by this dispatcher, whose lease can be lost. */
  const claimed = () => {
    jest.mocked(acceptHostStateChatTurn).mockResolvedValueOnce({
      runId: "hoststate:action-1",
      turnId: "hoststate:action-1",
      submissionId: "work:1",
    } as never)
    jest.mocked(claimHostStateChatTurnForDispatch).mockResolvedValueOnce("claimed" as never)
  }
  /** A look for a running turn that answers when the test lets it. */
  function heldLook(line: OwnerTurnLineDeps) {
    let answer = () => {}
    const looking = new Promise<void>((started) => {
      jest.mocked(line.turnRunning).mockImplementationOnce(() => {
        started()
        return new Promise<boolean>((resolve) => (answer = () => resolve(false)))
      })
    })
    return { looking, answer: () => answer() }
  }
  const line = (): OwnerTurnLineDeps => ({
    ...idleLine(),
    turnRunning: jest.fn(async () => false),
    pollMs: 1,
  })

  it("holds after a setup, while the Host looks for a turn that runs", async () => {
    const own = line()
    let look!: ReturnType<typeof heldLook>
    inEnvironment("s-1")
    await dispatcher({
      ownerTurnLine: () => own,
      projectRuntimeEnvelope: async () => undefined,
      setUpEnvironment: async () => {
        look = heldLook(own)
        return { ok: true }
      },
    })(enqueue("s-1"))
    await settled()
    await look.looking
    expect(stopPairedTurnAdmissions({ sessionId: "s-1" })).toBe(true)
    look.answer()
    await settled()
    expect(dispatched).toEqual([])
    expect(settleChatTurnMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ outcome: "cancelled", errorCode: "turn_stopped" })
    )
  })

  it("holds for a send with nothing to set up, while its history is prepared", async () => {
    claimed()
    let prepared = () => {}
    prepareTranscriptRuntimeSendMock.mockImplementationOnce(async (_sessionId, options) => {
      await new Promise<void>((resolve) => (prepared = resolve))
      return options
    })
    const send = dispatcher()(enqueue("s-1"))
    const refused = expect(send).rejects.toMatchObject({
      name: "HostStateDispatchAbandonedError",
      code: "turn_stopped",
    })
    await settled()
    expect(stopPairedTurnAdmissions({ sessionId: "s-1" })).toBe(true)
    prepared()
    await refused
    expect(dispatched).toEqual([])
    expect(settleChatTurnMock).toHaveBeenCalledWith({
      runId: "hoststate:action-1",
      outcome: "cancelled",
      errorCode: "turn_stopped",
    })
    expect(stopPairedTurnAdmissions({ sessionId: "s-1" })).toBe(false)
  })

  it("leaves a waiting message alone when the running turn is stopped", async () => {
    const own = line()
    jest.mocked(own.turnRunning).mockResolvedValue(true)
    await dispatcher({
      ownerTurnLine: () => own,
      projectRuntimeEnvelope: async () => undefined,
    })(enqueue("s-1"))
    await settled()
    expect(stopPairedTurnAdmissions({ sessionId: "s-1" })).toBe(false)
    jest.mocked(own.turnRunning).mockResolvedValue(false)
    await settled()
    expect(dispatched).toEqual(["s-1"])
  })

  it("sets nothing up once another owner has the turn", async () => {
    const own = line()
    jest.mocked(own.turnRunning).mockResolvedValue(true)
    const setUpEnvironment = jest.fn(async () => ({ ok: true as const }))
    claimed()
    inEnvironment("s-1")
    await dispatcher({
      ownerTurnLine: () => own,
      projectRuntimeEnvelope: async () => undefined,
      setUpEnvironment,
    })(enqueue("s-1"))
    await settled()
    leaseLost[0]()
    jest.mocked(own.turnRunning).mockResolvedValue(false)
    await settled()
    expect(setUpEnvironment).not.toHaveBeenCalled()
    expect(dispatched).toEqual([])
    // The new owner settles it.
    expect(settleChatTurnMock).not.toHaveBeenCalled()
  })

  it("ends a setup under way when the lease is lost", async () => {
    let signal: AbortSignal | undefined
    claimed()
    inEnvironment("s-1")
    await dispatcher({
      projectRuntimeEnvelope: async () => undefined,
      setUpEnvironment: async (input) => {
        signal = input.signal
        await new Promise((resolve) => input.signal?.addEventListener("abort", resolve))
        return { ok: false, code: "environment_setup_failed", message: "cancelled" }
      },
    })(enqueue("s-1"))
    await settled()
    leaseLost[0]()
    await settled()
    expect(signal?.aborted).toBe(true)
    expect(dispatched).toEqual([])
    expect(settleChatTurnMock).not.toHaveBeenCalled()
  })
})
