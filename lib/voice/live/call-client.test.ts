/** @jest-environment jsdom */
import { LiveVoiceCallError } from "@/lib/runtime/live-voice-call"
import type { LiveVoiceCallCandidate, LiveVoiceCallOrder, LiveVoiceCallPlan } from "./call"
import { connectLiveVoiceCall, isLiveVoiceCallAborted, type LiveVoiceCallLink } from "./call-client"
import type { LiveVoiceController, LiveVoiceControllerOptions } from "./controller"

const candidate = (id: string, over: object = {}) =>
  ({
    deploymentId: id,
    provider: "openai",
    modelOrResource: "m",
    region: "global",
    turnMode: "vad",
    tools: [{ type: "function", name: "search", parameters: {} }],
    capabilities: { supportsTools: true },
    ...over,
  }) as unknown as LiveVoiceCallCandidate

function setup(candidates: LiveVoiceCallCandidate[], failing: Record<number, Error> = {}) {
  const prompts = new Set<(id: string) => void>()
  const orders = new Set<(order: LiveVoiceCallOrder) => void>()
  const plan: LiveVoiceCallPlan = {
    candidates,
    contextTranscript: "earlier",
    contextLimits: { turnLimit: 1, characterLimit: 1 },
    connectTimeoutMs: 5,
    microphoneId: "mic",
    interruptionMode: "immediate",
    missing: { history: false, tools: true, droppedTools: 2, contextTruncated: false },
  }
  const link = {
    prepare: jest.fn(async () => plan),
    openSession: jest.fn(async () => ({ session: {}, sessionConfig: {} }) as never),
    decideTool: jest.fn(async () => ({ approved: true })),
    runTool: jest.fn(async () => ({ result: 1 })),
    cancelTool: jest.fn(),
    decideHandOver: jest.fn(async () => ({ say: "Which one?" })),
    report: jest.fn(),
    onPrompt: jest.fn((listener: (id: string) => void) => {
      prompts.add(listener)
      return () => prompts.delete(listener)
    }),
    onOrder: jest.fn((listener: (order: LiveVoiceCallOrder) => void) => {
      orders.add(listener)
      return () => orders.delete(listener)
    }),
  } satisfies LiveVoiceCallLink
  const streams: Array<{ stop: jest.Mock }> = []
  const openMicrophone = jest.fn(async () => {
    const track = { stop: jest.fn() }
    streams.push(track)
    return { getTracks: () => [track] } as never
  })
  const controllers: Array<{
    options: LiveVoiceControllerOptions
    stop: jest.Mock
    heard: jest.Mock
    voice: Record<"announce" | "withdrawAnnouncement" | "skipReply" | "silence", jest.Mock>
  }> = []
  const createController = (options: LiveVoiceControllerOptions) => {
    const failure = failing[controllers.length]
    const voice = {
      announce: jest.fn(async () => ({ end: "told", said: "It is." })),
      withdrawAnnouncement: jest.fn(),
      skipReply: jest.fn(),
      silence: jest.fn(),
    }
    const controller = {
      ...voice,
      options,
      start: jest.fn(async () => {
        if (failure) throw failure
      }),
      waitUntilReady: jest.fn(async () => undefined),
      waitUntilFirstAudioFrame: jest.fn(async () => undefined),
      stop: jest.fn(async () => undefined),
    }
    controllers.push({
      options,
      stop: controller.stop,
      heard: controller.waitUntilFirstAudioFrame,
      voice,
    })
    return controller as unknown as LiveVoiceController
  }
  const abort = new AbortController()
  const onController = jest.fn()
  const createAdapter = jest.fn(async () => ({}) as never)
  const connect = () =>
    connectLiveVoiceCall({
      link,
      sessionId: "s1",
      signal: abort.signal,
      onController,
      onToolRecord: jest.fn(),
      openMicrophone,
      createAdapter,
      createController,
    })
  return {
    link,
    prompts,
    orders,
    order: (order: LiveVoiceCallOrder) => orders.forEach((listener) => listener(order)),
    streams,
    openMicrophone,
    controllers,
    abort,
    onController,
    connect,
    createAdapter,
  }
}

it("connects the first deployment with the microphone it opened", async () => {
  const call = setup([candidate("d1")])
  const connected = await call.connect()
  expect(connected.candidate.deploymentId).toBe("d1")
  expect(connected.missing).toMatchObject({ tools: true, droppedTools: 2 })
  expect(call.openMicrophone).toHaveBeenCalledWith("mic")
  expect(call.controllers[0].options).toMatchObject({
    deviceId: "mic",
    contextTranscript: "earlier",
    connectTimeoutMs: 5,
  })
  expect(call.controllers[0].heard).toHaveBeenCalled()
  expect(call.streams[0].stop).not.toHaveBeenCalled()
  // The key stays in the main window.
  expect(call.createAdapter).toHaveBeenCalledWith(
    expect.objectContaining({ apiKey: "minted-by-the-main-window" })
  )
})

it("tries the next deployment with a fresh microphone, and tells what it goes without", async () => {
  const call = setup(
    [
      candidate("d1"),
      candidate("d2", {
        capabilities: { supportsTools: false, supportsContextSeed: false },
        tools: [],
      }),
    ],
    { 0: new Error("websocket closed") }
  )
  const connected = await call.connect()
  expect(connected.candidate.deploymentId).toBe("d2")
  expect(connected.missing).toEqual({
    history: true,
    tools: false,
    droppedTools: 0,
    contextTruncated: false,
  })
  expect(call.streams).toHaveLength(2)
  expect(call.streams[0].stop).toHaveBeenCalled()
  expect(call.controllers[0].stop).toHaveBeenCalled()
  expect(call.controllers[1].options.toolExecution).toBeUndefined()
})

it("says why when every deployment failed", async () => {
  const call = setup([candidate("d1"), candidate("d2")], {
    0: new Error("websocket closed"),
    1: new Error("429 rate limit exceeded"),
  })
  await expect(call.connect()).rejects.toMatchObject({ code: "rate-limit" })
  expect(call.onController).toHaveBeenLastCalledWith(null)
  expect(call.streams.every((stream) => stream.stop.mock.calls.length > 0)).toBe(true)
})

it("does not try another provider for a microphone it may not use", async () => {
  const call = setup([candidate("d1"), candidate("d2")])
  call.openMicrophone.mockRejectedValue(
    Object.assign(new Error("denied"), { name: "NotAllowedError" })
  )
  await expect(call.connect()).rejects.toMatchObject({ code: "device-permission" })
  expect(call.link.openSession).not.toHaveBeenCalled()
})

it("passes on a refusal of the main window as it is", async () => {
  const call = setup([candidate("d1"), candidate("d2")])
  call.link.openSession.mockRejectedValue(new LiveVoiceCallError("conversation-changed"))
  await expect(call.connect()).rejects.toMatchObject({ code: "conversation-changed" })
  expect(call.link.openSession).toHaveBeenCalledTimes(1)
})

it("hangs up while it connects, letting the microphone go", async () => {
  const call = setup([candidate("d1"), candidate("d2")])
  call.link.openSession.mockImplementation(async () => {
    call.abort.abort(new DOMException("The call ended", "AbortError"))
    return {} as never
  })
  const error = await call.connect().catch((cause: unknown) => cause)
  expect(isLiveVoiceCallAborted(error)).toBe(true)
  expect(call.streams[0].stop).toHaveBeenCalled()
  expect(call.controllers).toHaveLength(0)
})

it("waits for no sound when the person holds to talk", async () => {
  const call = setup([candidate("d1", { turnMode: "push-to-talk" })])
  await call.connect()
  expect(call.controllers[0].heard).not.toHaveBeenCalled()
})

describe("the running controller", () => {
  it("has its tool calls decided and run in the main window", async () => {
    const call = setup([candidate("d1")])
    await call.connect()
    const { toolExecution } = call.controllers[0].options
    const onPrompt = jest.fn()
    call.link.decideTool.mockImplementation(async () => {
      for (const listener of call.prompts) {
        listener("another")
        listener("tc1")
      }
      return { approved: true }
    })
    const ask = {
      callId: "tc1",
      toolName: "search",
      args: { q: 1 },
      signal: new AbortController().signal,
      onPrompt,
    }
    await expect(toolExecution!.approvals!.decide(ask)).resolves.toEqual({ approved: true })
    expect(onPrompt).toHaveBeenCalledTimes(1)
    expect(call.prompts.size).toBe(0)
    await expect(
      toolExecution!.approvals!.decide({ ...ask, signal: AbortSignal.abort() })
    ).resolves.toEqual({ approved: false })
    await toolExecution!.execute({ callId: "tc1" } as never)
    expect(call.link.runTool).toHaveBeenCalledWith("tc1")
    toolExecution!.approvals!.cancel("tc1")
    expect(call.link.cancelTool).toHaveBeenCalledWith("tc1")
  })

  it("has what is handed over worked out in the main window", async () => {
    const handsOver = { capabilities: { supportsTools: false, handsOver: true } }
    const call = setup([candidate("d1", handsOver)])
    const connected = await call.connect()
    expect(connected.missing).toMatchObject({ tools: true, droppedTools: 2 })

    const { decideHandOver, toolExecution } = call.controllers[0].options
    expect(toolExecution).toBeDefined()
    const request = { conversation: "User: stop it", done: [] }
    await expect(decideHandOver!(request)).resolves.toEqual({ say: "Which one?" })
    expect(call.link.decideHandOver).toHaveBeenCalledWith(request)
  })

  it("restores the same deployment, and reports usage and events", async () => {
    const call = setup([candidate("d1")])
    await call.connect()
    const { options } = call.controllers[0]
    await options.reconnectSession!({ resumptionHandle: "h" })
    expect(call.link.openSession).toHaveBeenLastCalledWith({
      deploymentId: "d1",
      reconnect: true,
      resumptionHandle: "h",
    })
    options.onUsage!({ operationKey: "o", usage: { seconds: 1 }, mode: "increment" })
    options.track!("voice.error", { provider: "openai", code: "network" } as never)
    expect(call.link.report.mock.calls.map(([report]) => report.kind)).toEqual(["usage", "event"])
  })

  it("keeps talking when this window is put away", async () => {
    const call = setup([candidate("d1")])
    await call.connect()
    const onBackgrounded = jest.fn()
    const monitor = call.controllers[0].options.createLifecycleMonitor!({
      getSelectedDeviceId: () => undefined,
      onBackgrounded,
      onForegrounded: jest.fn(),
      onRouteChanged: jest.fn(),
    })
    monitor.start()
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true })
    document.dispatchEvent(new Event("visibilitychange"))
    await Promise.resolve()
    expect(onBackgrounded).not.toHaveBeenCalled()
    monitor.dispose()
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true })
  })

  it("is the voice of the main window's desk until the call ends", async () => {
    const call = setup([candidate("d1"), candidate("d2")], { 0: new Error("socket closed") })
    await call.connect()
    // The deployment that failed left nobody behind to speak twice.
    expect(call.orders.size).toBe(1)
    const { voice } = call.controllers[1]
    call.order({ kind: "say", line: 7, id: "result:t1", text: "Task 1 is finished." })
    call.order({ kind: "withdraw", id: "approval:1" })
    call.order({ kind: "skip-reply" })
    call.order({ kind: "silence" })
    await Promise.resolve()
    expect(voice.announce).toHaveBeenCalledWith("result:t1", "Task 1 is finished.")
    expect(voice.withdrawAnnouncement).toHaveBeenCalledWith("approval:1")
    expect(voice.skipReply).toHaveBeenCalledTimes(1)
    expect(voice.silence).toHaveBeenCalledTimes(1)
    expect(call.link.report).toHaveBeenCalledWith({
      kind: "said",
      line: 7,
      outcome: { end: "told", said: "It is." },
    })

    call.abort.abort()
    expect(call.orders.size).toBe(0)
  })

  it("tells the main window what the person said", async () => {
    const call = setup([candidate("d1")])
    await call.connect()
    const utterance = { text: "stop", command: "stop" as const, overVoice: true }
    call.controllers[0].options.onHeard!(utterance)
    expect(call.link.report).toHaveBeenCalledWith({ kind: "heard", utterance })
  })
})
