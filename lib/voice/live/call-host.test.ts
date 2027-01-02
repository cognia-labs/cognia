/** @jest-environment jsdom */
import {
  __resetLiveVoiceFocusForTests,
  acquireLiveVoiceFocus,
  isLiveVoiceFocusActive,
} from "@/lib/runtime/audio-focus"
import { DEFAULT_LIVE_VOICE_SETTINGS } from "@cognia/agent-config-types"

const settings = {
  selectedMicId: "mic-1",
  permissionMode: "default",
  liveVoice: {
    ...DEFAULT_LIVE_VOICE_SETTINGS,
    enabled: true,
    region: "global",
    fallbackEnabled: true,
    maxCandidates: 2,
    instructions: "Be brief.",
    deployments: [
      { id: "d1", provider: "openai", region: "global", enabled: true },
      { id: "d2", provider: "google", region: "global", enabled: true },
    ],
  },
}
jest.mock("@/lib/speech/settings", () => ({
  speechSettingsView: { get: () => settings },
  getLiveVoiceTurnControlPrefs: () => ({ turnMode: "push-to-talk", interruptionMode: "immediate" }),
}))
let keys: Record<string, string> = {}
jest.mock("@/lib/speech/provider-keys", () => ({
  ensureSpeechProviderKeys: jest.fn(async () => undefined),
  speechProviderKeys: () => keys,
}))
const stopReadAloud = jest.fn()
jest.mock("@/lib/tts/tts-orchestrator", () => ({
  ttsOrchestrator: { stop: () => stopReadAloud() },
}))
const trackEvent = jest.fn(async (..._args: unknown[]) => true)
jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...args: unknown[]) => trackEvent(...args),
}))
const onSaved = jest.fn()
const execute = jest.fn(
  async (_request: { args: unknown; signal: AbortSignal }) =>
    ({ result: { at: new Date(0) } }) as object
)
const buildBindings = jest.fn()
jest.mock("./runtime-bindings", () => ({
  buildLiveVoiceRuntimeBindings: (options: unknown) => buildBindings(options),
}))
let desktopPossible = true
jest.mock("./desktop-choice", () => ({
  ...jest.requireActual("./desktop-choice"),
  desktopTasksPossible: async () => desktopPossible,
}))
const resolveSession = jest.fn()
jest.mock("./session", () => ({
  ...jest.requireActual("./session"),
  resolveLiveVoiceSession: (request: unknown) => resolveSession(request),
}))
const requestApproval = jest.fn()
const cancelApproval = jest.fn()
let willPrompt = true
jest.mock("./approval", () => ({
  requestRealtimeToolApproval: (request: unknown) => requestApproval(request),
  cancelRealtimeToolApproval: (...args: unknown[]) => cancelApproval(...args),
  realtimeToolWillPrompt: () => willPrompt,
}))
const persisters: Array<{
  options: { onInvalidated(): void; onPersisted(messages: unknown[]): void }
  append: jest.Mock
  flush: jest.Mock
  dispose: jest.Mock
  isInvalidated: boolean
}> = []
jest.mock("./persist-turns", () => ({
  createLiveVoiceTurnPersister: (options: never) => {
    const persister = {
      options,
      append: jest.fn(async () => undefined),
      flush: jest.fn(async () => undefined),
      dispose: jest.fn(),
      isInvalidated: false,
    }
    persisters.push(persister)
    return persister
  },
}))
const recordUsage = jest.fn(async (_input: unknown) => undefined)
jest.mock("./usage", () => ({ recordLiveVoiceUsageLedger: (input: unknown) => recordUsage(input) }))

let desk: {
  voice: CallVoice
  onTasks(tasks: unknown[], atDesktop: ReadonlySet<string>): void
  at: jest.Mock
  heard: jest.Mock
  stop: jest.Mock
  close: jest.Mock
}
const openDesk = jest.fn()
jest.mock("./call-desk", () => ({
  openCallDesk: (options: object) => {
    openDesk()
    desk = {
      ...options,
      at: jest.fn(),
      heard: jest.fn(),
      stop: jest.fn(),
      close: jest.fn(),
    } as never
    return desk
  },
}))

import type { CallVoice } from "./call-desk"
import { createLiveVoiceCallHost } from "./call-host"
import { useDesktopChoice } from "./desktop-choice"

const emit = jest.fn()
const onPhase = jest.fn()
const onTaskPage = jest.fn()
const hosts: ReturnType<typeof createLiveVoiceCallHost>[] = []
const newHost = () => {
  hosts.push(
    createLiveVoiceCallHost({ emit, onPhase, onSaved, onTaskPage, permissionMode: () => "plan" })
  )
  return hosts.at(-1)!
}
afterEach(() => {
  for (const host of hosts.splice(0)) host.drop()
})
const conversation = { sessionId: "s1", persona: "You are Pebble, a stone." }
const turns = [{ id: "t1", role: "user" as const, text: "Hi" }]
const session = { provider: "openai", modelOrResource: "gpt-realtime", region: "global" }

beforeEach(() => {
  jest.clearAllMocks()
  __resetLiveVoiceFocusForTests()
  persisters.length = 0
  keys = { openai: "k", google: "k" }
  willPrompt = true
  desktopPossible = true
  buildBindings.mockResolvedValue({
    tools: [{ type: "function", name: "search", parameters: {} }],
    toolExecution: { sessionId: "s1", policy: {}, allowedToolNames: new Set(["search"]), execute },
    contextTranscript: "User: earlier",
    contextTruncated: true,
    droppedTools: [{}],
    historyUnavailable: false,
    toolsUnavailable: false,
  })
  resolveSession.mockResolvedValue({ session, sessionConfig: { voice: "v" } })
  requestApproval.mockResolvedValue({ approved: true, reason: "user" })
})

describe("getting a call ready", () => {
  it("plans every deployment, best first, and quiets this window", async () => {
    const host = newHost()
    const plan = await host.prepare("call-1", conversation)
    expect(plan.candidates.map((entry) => [entry.deploymentId, entry.turnMode])).toEqual([
      ["d1", "push-to-talk"],
      // This provider has no push to talk.
      ["d2", "vad"],
    ])
    expect(plan).toMatchObject({
      contextTranscript: "User: earlier",
      microphoneId: "mic-1",
      missing: { history: false, tools: false, droppedTools: 1, contextTruncated: true },
    })
    expect(stopReadAloud).toHaveBeenCalled()
    expect(isLiveVoiceFocusActive()).toBe(true)
    expect(onPhase).toHaveBeenLastCalledWith("connecting")
    expect(buildBindings.mock.calls[0][0]).toMatchObject({
      policy: { permissionMode: "plan" },
      defaultPermissionMode: "default",
    })
    // It crosses to the other window by structured clone.
    expect(structuredClone(plan)).toEqual(plan)
  })

  it("says why there can be no call, and leaves nothing behind", async () => {
    keys = {}
    await expect(newHost().prepare("call-1", conversation)).rejects.toMatchObject({
      code: "missing-credential",
    })
    expect(isLiveVoiceFocusActive()).toBe(false)
  })

  it("does not talk over a call of this window's own", async () => {
    acquireLiveVoiceFocus("composer")
    await expect(newHost().prepare("call-1", conversation)).rejects.toMatchObject({ code: "busy" })
  })

  it("replaces the call it was running", async () => {
    const host = newHost()
    await host.prepare("call-1", conversation)
    await host.prepare("call-2", conversation)
    await expect(
      host.openSession("call-1", { deploymentId: "d1", reconnect: false })
    ).rejects.toMatchObject({ code: "conversation-changed" })
    expect(isLiveVoiceFocusActive()).toBe(true)
  })

  it("gives up when the card leaves while it reads", async () => {
    const host = newHost()
    const pending = host.prepare("call-1", conversation)
    host.drop()
    await expect(pending).rejects.toMatchObject({ code: "conversation-changed" })
    expect(isLiveVoiceFocusActive()).toBe(false)
  })
})

describe("the session", () => {
  it("mints for exactly the deployment asked for, speaking as the pet", async () => {
    const host = newHost()
    await host.prepare("call-1", conversation)
    await expect(
      host.openSession("call-1", { deploymentId: "d2", reconnect: false })
    ).resolves.toEqual({ session, sessionConfig: { voice: "v" } })
    const request = resolveSession.mock.calls[0][0]
    expect(request.settings.deployments.map((entry: { id: string }) => entry.id)).toEqual(["d2"])
    expect(request.settings.fallbackEnabled).toBe(false)
    expect(request.instructions).toBe("You are Pebble, a stone.\n\nBe brief.")
    expect(request.turnMode).toBe("vad")
  })

  it("keeps the transcript through a reconnect, and starts one per deployment tried", async () => {
    const host = newHost()
    await host.prepare("call-1", conversation)
    await host.openSession("call-1", { deploymentId: "d1", reconnect: false })
    await host.openSession("call-1", { deploymentId: "d2", reconnect: false })
    expect(persisters).toHaveLength(2)
    expect(persisters[0].dispose).toHaveBeenCalled()
    await host.openSession("call-1", { deploymentId: "d2", reconnect: true, resumptionHandle: "h" })
    expect(persisters).toHaveLength(2)
    expect(resolveSession.mock.calls[2][0].resumptionHandle).toBe("h")
  })

  it("classifies a refused mint, and refuses a deployment it did not plan", async () => {
    const host = newHost()
    await host.prepare("call-1", conversation)
    resolveSession.mockRejectedValue(new Error("401 unauthorized"))
    await expect(
      host.openSession("call-1", { deploymentId: "d1", reconnect: false })
    ).rejects.toMatchObject({ code: "authentication" })
    await expect(
      host.openSession("call-1", { deploymentId: "other", reconnect: false })
    ).rejects.toMatchObject({ code: "none-eligible" })
  })
})

describe("tool calls", () => {
  const search = { toolCallId: "tc1", toolName: "search", args: { q: "tea" } }

  it("asks the person, then runs what was approved, once", async () => {
    const host = newHost()
    await host.prepare("call-1", conversation)
    await expect(host.decideTool("call-1", search)).resolves.toEqual({ approved: true })
    expect(emit).toHaveBeenCalledWith("call-1", { kind: "prompt", toolCallId: "tc1" })
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s1", callId: "tc1", args: { q: "tea" } })
    )
    const effect = { done: true, what: "started", task: 1 }
    execute.mockResolvedValueOnce({ result: { at: new Date(0) }, effect })
    const outcome = await host.runTool("call-1", "tc1")
    expect(execute.mock.calls[0][0]).toMatchObject({ args: { q: "tea" } })
    // A result crosses as plain data.
    expect(outcome).toEqual({ result: { at: "1970-01-01T00:00:00.000Z" }, effect })
    await expect(host.runTool("call-1", "tc1")).resolves.toHaveProperty("error")
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it("holds no audio for a call the rules already allow", async () => {
    willPrompt = false
    const host = newHost()
    await host.prepare("call-1", conversation)
    await host.decideTool("call-1", search)
    expect(emit).not.toHaveBeenCalled()
  })

  it("runs nothing that was denied, not offered or never asked about", async () => {
    const host = newHost()
    await host.prepare("call-1", conversation)
    requestApproval.mockResolvedValue({ approved: false, reason: "user" })
    await expect(host.decideTool("call-1", search)).resolves.toEqual({ approved: false })
    await expect(
      host.decideTool("call-1", { ...search, toolCallId: "tc2", toolName: "rm" })
    ).resolves.toEqual({ approved: false })
    for (const id of ["tc1", "tc2", "tc3"]) {
      await expect(host.runTool("call-1", id)).resolves.toHaveProperty("error")
    }
    expect(execute).not.toHaveBeenCalled()
  })

  it("cancels an ask, and a run, when the call ends", async () => {
    const host = newHost()
    await host.prepare("call-1", conversation)
    await host.decideTool("call-1", search)
    let signal: AbortSignal | undefined
    execute.mockImplementationOnce(
      (request) =>
        new Promise((resolve) => {
          signal = request.signal
          request.signal.addEventListener("abort", () => resolve({ error: "cancelled" }))
        })
    )
    const run = host.runTool("call-1", "tc1")
    await host.end("call-1", { turns: [], tools: [] })
    await expect(run).resolves.toEqual({ error: "cancelled" })
    expect(signal?.aborted).toBe(true)
    expect(cancelApproval).toHaveBeenCalledWith("s1", "tc1")
  })
})

describe("the transcript", () => {
  const connected = async () => {
    const host = newHost()
    await host.prepare("call-1", conversation)
    await host.openSession("call-1", { deploymentId: "d1", reconnect: false })
    return { host, persister: persisters[0] }
  }

  it("joins the conversation as it is said, and once more at the end", async () => {
    const { host, persister } = await connected()
    await host.save("call-1", { turns, tools: [] })
    expect(persister.append).toHaveBeenCalledWith(turns, [])
    persister.options.onPersisted([{ id: "m1" }])
    persister.options.onPersisted([])
    expect(onSaved.mock.calls).toEqual([["s1", [{ id: "m1" }]]])
    await host.end("call-1", { turns, tools: [] })
    expect(persister.flush).toHaveBeenCalledWith(turns, [])
    expect(persister.dispose).toHaveBeenCalled()
    expect(onPhase).toHaveBeenLastCalledWith(null)
    expect(isLiveVoiceFocusActive()).toBe(false)
  })

  it("keeps a call it could not save until the retry", async () => {
    const { host, persister } = await connected()
    persister.flush.mockRejectedValueOnce(new Error("quota"))
    await expect(host.end("call-1", { turns, tools: [] })).rejects.toThrow("quota")
    expect(persister.dispose).not.toHaveBeenCalled()
    await host.end("call-1", { turns, tools: [] })
    expect(persister.flush).toHaveBeenCalledTimes(2)
    expect(persister.dispose).toHaveBeenCalled()
    // Saved: another repeat does nothing.
    await host.end("call-1", { turns, tools: [] })
    expect(persister.flush).toHaveBeenCalledTimes(2)
  })

  it("ends the call when its conversation is gone, without an error to retry", async () => {
    const { host, persister } = await connected()
    persister.isInvalidated = true
    persister.options.onInvalidated()
    expect(emit).toHaveBeenCalledWith("call-1", { kind: "ended", code: "conversation-changed" })
    expect(isLiveVoiceFocusActive()).toBe(false)
    await expect(host.end("call-1", { turns, tools: [] })).resolves.toBeUndefined()
  })

  it("saves what it has when the card disappears", async () => {
    const { host, persister } = await connected()
    host.drop()
    expect(persister.flush).toHaveBeenCalled()
    expect(isLiveVoiceFocusActive()).toBe(false)
  })
})

it("passes on the phase, the usage and the call's own events", async () => {
  const host = newHost()
  await host.prepare("call-1", conversation)
  const usage = { kind: "usage", operationKey: "r1", usage: { seconds: 2 } } as const
  host.report("call-1", usage)
  expect(recordUsage).not.toHaveBeenCalled()
  await host.openSession("call-1", { deploymentId: "d1", reconnect: false })
  host.report("call-1", usage)
  expect(recordUsage).toHaveBeenCalledWith(
    expect.objectContaining({ callId: "call-1", sessionId: "s1", model: "gpt-realtime" })
  )
  host.report("call-1", { kind: "phase", phase: "listening" })
  expect(onPhase).toHaveBeenLastCalledWith("listening")
  host.report("call-1", { kind: "event", name: "voice.error", attributes: { code: "network" } })
  host.report("call-1", { kind: "event", name: "app.started", attributes: {} })
  expect(trackEvent.mock.calls).toEqual([["voice.error", { code: "network" }]])
  host.report("other", { kind: "phase", phase: "error" })
  expect(onPhase).toHaveBeenLastCalledWith("listening")
})

it("still records what a call cost that has just ended, and only that one", async () => {
  const host = newHost()
  await host.prepare("call-1", conversation)
  await host.openSession("call-1", { deploymentId: "d1", reconnect: false })
  await host.end("call-1", { turns, tools: [] })
  const usage = { kind: "usage", operationKey: "session:1", usage: { seconds: 42 } } as const
  host.report("call-1", usage)
  expect(recordUsage).toHaveBeenCalledWith(
    expect.objectContaining({ callId: "call-1", sessionId: "s1", usage: { seconds: 42 } })
  )

  await host.prepare("call-2", conversation)
  host.report("call-1", usage)
  expect(recordUsage).toHaveBeenCalledTimes(2)
  host.report("call-0", usage)
  expect(recordUsage).toHaveBeenCalledTimes(2)
})

describe("a hand-over", () => {
  const request = { conversation: "User: how is it going", done: [] }

  it("is worked out here, for the call that runs", async () => {
    const decideHandOver = jest.fn(async () => ({ say: "Two run." }))
    buildBindings.mockResolvedValue({
      tools: [],
      droppedTools: [],
      historyUnavailable: false,
      toolsUnavailable: false,
      decideHandOver,
    })
    const host = newHost()
    await host.prepare("call-1", conversation)

    await expect(host.decideHandOver("call-1", request)).resolves.toEqual({ say: "Two run." })
    expect(decideHandOver).toHaveBeenCalledWith(request)
    await expect(host.decideHandOver("call-0", request)).rejects.toMatchObject({
      code: "conversation-changed",
    })
  })

  it("comes to nothing where the call has no tools", async () => {
    const host = newHost()
    await host.prepare("call-1", conversation)
    await expect(host.decideHandOver("call-1", request)).resolves.toEqual({ calls: [] })
  })
})

describe("the desk for the call's tasks", () => {
  const listening = async () => {
    const host = newHost()
    await host.prepare("call-1", conversation)
    host.report("call-1", { kind: "phase", phase: "connecting" })
    expect(openDesk).not.toHaveBeenCalled()
    host.report("call-1", { kind: "phase", phase: "listening" })
    host.report("call-1", { kind: "phase", phase: "thinking" })
    host.report("call-1", { kind: "phase", phase: "listening" })
    expect(openDesk).toHaveBeenCalledTimes(1)
    return host
  }

  it("works from the first moment somebody listens to the end of the call", async () => {
    const host = await listening()
    expect(desk.at).toHaveBeenCalledWith("s1")
    const utterance = { text: "yes", command: "yes" as const, overVoice: false }
    host.report("call-1", { kind: "heard", utterance })
    expect(desk.heard).toHaveBeenCalledWith(utterance)
    host.report("call-1", { kind: "stop" })
    expect(desk.stop).toHaveBeenCalledTimes(1)
    await host.end("call-1", { turns: [], tools: [] })
    expect(desk.close).toHaveBeenCalledTimes(1)
    expect(onTaskPage).toHaveBeenLastCalledWith(null)
  })

  it("speaks with the card's voice, and learns how each line ended", async () => {
    const host = await listening()
    const first = desk.voice.announce("approval:1", "May it?")
    const again = desk.voice.announce("approval:1", "May it?")
    const lines = emit.mock.calls.map(([, update]) => update).filter(({ kind }) => kind === "say")
    expect(lines).toEqual([
      { kind: "say", line: expect.any(Number), id: "approval:1", text: "May it?" },
      { kind: "say", line: expect.any(Number), id: "approval:1", text: "May it?" },
    ])
    host.report("call-1", {
      kind: "said",
      line: lines[1].line,
      outcome: { end: "told", said: "a" },
    })
    host.report("call-1", {
      kind: "said",
      line: lines[0].line,
      outcome: { end: "unsaid", said: "" },
    })
    await expect(first).resolves.toEqual({ end: "unsaid", said: "" })
    await expect(again).resolves.toEqual({ end: "told", said: "a" })

    desk.voice.withdrawAnnouncement("approval:1")
    desk.voice.skipReply()
    desk.voice.silence()
    expect(emit.mock.calls.slice(-3)).toEqual([
      ["call-1", { kind: "withdraw", id: "approval:1" }],
      ["call-1", { kind: "skip-reply" }],
      ["call-1", { kind: "silence" }],
    ])
  })

  it("counts the call's tasks for the card, and knows where this window shows them", async () => {
    await listening()
    const entry = (id: string, over: object = {}, approvals: object[] = []) => ({
      number: 1,
      approvals,
      task: { id, agentId: "pebble", status: "in_progress", updatedAt: 0, ...over },
    })
    // What was over before the call is not its business.
    desk.onTasks([entry("old", { status: "completed" }), entry("t1")], new Set())
    expect(emit).toHaveBeenLastCalledWith("call-1", {
      kind: "tasks",
      tasks: { total: 1, asking: 0 },
    })
    expect(onTaskPage).toHaveBeenLastCalledWith("/agents?id=pebble&mode=tasks&task=t1")

    desk.onTasks([entry("t1"), entry("t2")], new Set())
    expect(onTaskPage).toHaveBeenLastCalledWith("/agents?id=pebble&mode=tasks")

    desk.onTasks([entry("t1"), entry("t2", {}, [{ runId: "execution:a2" }])], new Set(["t1"]))
    expect(emit).toHaveBeenLastCalledWith("call-1", {
      kind: "tasks",
      // The desktop asks for the other one.
      tasks: { total: 2, asking: 2 },
    })
    expect(onTaskPage).toHaveBeenLastCalledWith("/agent-runs?run=execution%3Aa2")
  })

  describe("the window for desktop tasks", () => {
    const window = { processId: 1, windowId: 2, appName: "Notes", title: "Groceries" }
    const tick = async () => {
      for (let turn = 0; turn < 5; turn++) await Promise.resolve()
    }
    const told = () =>
      emit.mock.calls.map(([, update]) => update).filter(({ kind }) => kind === "desktop")

    it("is told to the card, now and when another one is chosen", async () => {
      useDesktopChoice.getState().choose(window)
      const host = await listening()
      await tick()
      useDesktopChoice.getState().ask()
      useDesktopChoice.getState().choose(null)
      expect(told()).toEqual([
        { kind: "desktop", window: "Notes: Groceries" },
        { kind: "desktop", window: null },
      ])

      host.drop()
      useDesktopChoice.getState().choose(window)
      expect(told()).toHaveLength(2)
      useDesktopChoice.getState().reset()
    })

    it("is not offered where nothing can work on the desktop", async () => {
      desktopPossible = false
      await listening()
      await tick()
      expect(told()).toEqual([])
    })
  })
})
