import type { AgentExecutionHandle } from "@/lib/ai/agent/execution/agent-execution-handle"
import {
  abortRunningChatTurn,
  closeChatSession,
  compactChatSession,
  resetChatRuntime,
  rewindChatFiles,
  setChatSessionModel,
} from "./agent-chat-session-controls"
import { registerPairedExternalRunStop } from "@/lib/ai/agent/external/runtimes/remote/paired-run-stops"

const sidecar = {
  closeSession: jest.fn(async (..._args: unknown[]) => undefined),
  compactSession: jest.fn(async (..._args: unknown[]) => undefined),
  setSessionModel: jest.fn(async (..._args: unknown[]) => undefined),
}
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  closeSession: (...args: unknown[]) => sidecar.closeSession(...args),
  compactSession: (...args: unknown[]) => sidecar.compactSession(...args),
  setSessionModel: (...args: unknown[]) => sidecar.setSessionModel(...args),
  interruptSession: jest.fn(),
}))

const refreshGitStatus = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/git/load", () => ({
  refreshGitStatus: (...args: unknown[]) => refreshGitStatus(...args),
}))

function handle() {
  return {
    compact: jest.fn(async () => undefined),
    setModel: jest.fn(async () => undefined),
    cancel: jest.fn(async () => undefined),
    rewindFiles: jest.fn(async () => ({ files: ["a.ts"] })),
  } as unknown as AgentExecutionHandle & Record<string, jest.Mock>
}

beforeEach(() => jest.clearAllMocks())

it("compacts and switches models on the session's execution handle when one runs it", async () => {
  const h = handle()
  const ctx = { getExecutionHandle: () => h }

  await compactChatSession(ctx, "chat")
  await setChatSessionModel(ctx, "chat", "opus")

  expect(h.compact).toHaveBeenCalled()
  expect(h.setModel).toHaveBeenCalledWith("opus")
  expect(sidecar.compactSession).not.toHaveBeenCalled()
  expect(sidecar.setSessionModel).not.toHaveBeenCalled()
})

it("falls back to the sidecar session without an execution handle", async () => {
  const ctx = { getExecutionHandle: () => undefined }

  await compactChatSession(ctx, "chat")
  await setChatSessionModel(ctx, "chat", "opus")

  expect(sidecar.compactSession).toHaveBeenCalledWith("chat")
  expect(sidecar.setSessionModel).toHaveBeenCalledWith("chat", "opus")
})

it("forgets the handle on reset even when cancelling it fails", async () => {
  const h = handle()
  ;(h.cancel as jest.Mock).mockRejectedValue(new Error("gone"))
  const handles = new Map([["chat", h]])
  const unregister = jest.fn()
  const ctx = {
    executionHandlesRef: { current: handles },
    executionHandleDirectory: { unregister } as never,
    getExecutionHandle: () => h,
  }

  await expect(resetChatRuntime(ctx, "chat")).rejects.toThrow("gone")

  expect(handles.has("chat")).toBe(false)
  expect(unregister).toHaveBeenCalledWith("chat", h)
  expect(sidecar.closeSession).not.toHaveBeenCalled()
})

it("rewinds files through the handle and refreshes git status only for a real rewind", async () => {
  const h = handle()
  const ctx = { getExecutionHandle: () => h }

  await expect(rewindChatFiles(ctx, "chat", "cp-1", true)).resolves.toEqual({ files: ["a.ts"] })
  expect(h.rewindFiles).toHaveBeenCalledWith("cp-1", { dryRun: true })
  expect(refreshGitStatus).not.toHaveBeenCalled()

  await rewindChatFiles(ctx, "chat", "cp-1", false)
  expect(refreshGitStatus).toHaveBeenCalledTimes(1)
})

it("refuses a rewind when no execution handle holds the checkpoints", async () => {
  await expect(
    rewindChatFiles({ getExecutionHandle: () => undefined }, "chat", "cp-1", false)
  ).rejects.toThrow("checkpoint execution handle is unavailable")
})

it("routes Stop to the pinned paired external runId/origin before native session_start (A10)", async () => {
  const gatewayController = new AbortController()
  const cancelPinned = jest.fn(async () => undefined)
  const interrupt = jest.fn(async () => undefined)
  const stop = (gateways: [string, AbortController][]) =>
    abortRunningChatTurn(
      {
        standaloneAbortRef: { current: new Map() },
        externalGatewayAbortRef: { current: new Map(gateways) },
        getExecutionHandle: () => ({ interrupt }) as never,
      },
      "chat-paired",
      false
    )
  const unregister = registerPairedExternalRunStop("chat-paired", cancelPinned)
  try {
    await stop([["chat-paired", gatewayController]])
    expect(gatewayController.signal.aborted).toBe(true)
    expect(cancelPinned).toHaveBeenCalledTimes(1)
    expect(interrupt).not.toHaveBeenCalled()
  } finally {
    unregister()
  }
  // Once the paired run is over, Stop is for whatever runs the session next.
  await stop([])
  expect(interrupt).toHaveBeenCalledTimes(1)
  expect(cancelPinned).toHaveBeenCalledTimes(1)
})

it("routes closeChatSession through the paired run's stop before aborting gatewayController (P2-5)", async () => {
  const order: string[] = []
  const gatewayController = new AbortController()
  gatewayController.signal.addEventListener("abort", () => order.push("abort"))
  const cancelPinned = jest.fn(async () => {
    order.push("cancel")
  })
  const unregister = registerPairedExternalRunStop("chat-close-paired", cancelPinned)
  try {
    await closeChatSession(
      {
        messagesMirrorRef: { current: new Map() },
        standaloneAbortRef: { current: new Map() },
        externalGatewayAbortRef: { current: new Map([["chat-close-paired", gatewayController]]) },
        releaseExternalToolHost: jest.fn(async () => undefined),
        executionHandlesRef: { current: new Map() },
        executionHandleDirectory: { unregister: jest.fn() } as never,
        getExecutionHandle: () => undefined,
        registry: { release: jest.fn() } as never,
      },
      "chat-close-paired"
    )
    expect(cancelPinned).toHaveBeenCalledTimes(1)
    expect(gatewayController.signal.aborted).toBe(true)
    expect(order).toEqual(["cancel", "abort"])
  } finally {
    unregister()
  }
})

it("routes Stop only to the paired Host for that specific active turn", async () => {
  const sessionId = "paired-stop"
  const { attachWorkflowRenderer } = await import("@/lib/task-workspace/workflow-channel")
  const { stopChatTurn } = await import("./agent-chat-session-controls")
  const send = jest.fn()
  let receive!: (x: unknown) => void
  let close!: () => void
  attachWorkflowRenderer(
    {
      send,
      listen(fn, disconnect) {
        receive = fn
        close = disconnect
        return jest.fn()
      },
    },
    { sessionId }
  )
  receive({ sessionId, kind: "state", ticket: "test", state: "ready", choices: [] })
  receive({
    sessionId,
    kind: "transcript",
    seq: 1,
    from: 0,
    status: "streaming",
    errorMessage: null,
    turnId: "u",
    messages: [{ role: "user", id: "u", parts: [{ type: "text", text: "hello" }] }],
  })
  const stop = stopChatTurn({} as Parameters<typeof stopChatTurn>[0], sessionId)
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "stop-chat", turnId: "u" }))
  receive({
    sessionId,
    kind: "accepted",
    requestId: send.mock.calls.at(-1)?.[0].requestId,
    accepted: true,
  })
  await stop
  close()
})
