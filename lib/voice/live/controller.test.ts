import type {
  Experimental_RealtimeModelV4 as RealtimeModel,
  Experimental_RealtimeModelV4ClientEvent as RealtimeClientEvent,
  Experimental_RealtimeModelV4ServerEvent as RealtimeServerEvent,
} from "@ai-sdk/provider"

import type { MicCapture } from "./capture"
import { createLiveVoiceController, type LiveVoiceControllerOptions } from "./controller"
import type { HandOverDecision } from "./hand-over"
import { liveStartEvent } from "./openai-live-adapter"
import { decodeDownlinkAudio, encodeUplinkAudio } from "./pcm-codec"
import { liveVoiceTurnId } from "./reducer"
import type { LiveVoiceTransport, LiveVoiceTransportOptions } from "./transport"
import type {
  LiveVoiceCapabilities,
  PreparedEphemeralRealtimeSession,
  PreparedRealtimeSession,
} from "./types"

const trackEventMock = jest.fn()

jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...args: unknown[]) => trackEventMock(...args),
}))

const CAPABILITIES: LiveVoiceCapabilities = {
  supportsTools: true,
  supportsServerVad: true,
  supportsBargeIn: true,
  supportsInputTranscript: true,
  supportsOutputTranscript: true,
  inputSampleRate: 24_000,
  outputSampleRate: 24_000,
  regions: ["global"],
  transport: "browser",
}

function session(
  overrides: Partial<PreparedEphemeralRealtimeSession> = {}
): PreparedRealtimeSession {
  return {
    connection: "ephemeral",
    deploymentId: "d1",
    provider: "openai",
    region: "global",
    modelOrResource: "gpt-realtime-2.1",
    token: "ek_secret",
    url: "wss://provider.example/realtime",
    capabilities: CAPABILITIES,
    ...overrides,
  }
}

class FakeTransport {
  sent: RealtimeClientEvent[] = []
  connected: PreparedRealtimeSession | null = null
  closed: { code?: number; reason?: string } | null = null
  connect(target: PreparedRealtimeSession) {
    this.connected = target
  }
  send(event: RealtimeClientEvent) {
    this.sent.push(event)
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason }
  }
  get isOpen() {
    return this.connected !== null && this.closed === null
  }
  eventsOfType(type: string) {
    return this.sent.filter((event) => event.type === type)
  }
}

class FakePlayback {
  queued: string[] = []
  interrupts = 0
  turnEnds = 0
  stopped = false
  played = 0
  active = false
  onEnded?: () => void
  enqueueBase64(base64: string) {
    this.queued.push(base64)
    this.active = true
  }
  interrupt() {
    this.interrupts++
    this.played = 0
    this.active = false
  }
  playedMs() {
    return this.played
  }
  endTurn() {
    this.turnEnds++
  }
  drain() {
    this.active = false
    this.onEnded?.()
  }
  stop() {
    this.stopped = true
  }
  get state() {
    return this.active ? "playing" : "idle"
  }
}

class FakeCapture {
  started = false
  disposed = false
  muted = false
  device: string | undefined
  sampleRate: number
  sampleRateMatches: boolean
  onFrame: (frame: { samples: Float32Array; rms: number }) => void
  constructor(
    onFrame: (frame: { samples: Float32Array; rms: number }) => void,
    sampleRate = 24_000,
    matches = true
  ) {
    this.onFrame = onFrame
    this.sampleRate = sampleRate
    this.sampleRateMatches = matches
  }
  async start() {
    this.started = true
  }
  setMuted(muted: boolean) {
    this.muted = muted
  }
  async setDevice(deviceId: string | undefined) {
    this.device = deviceId
  }
  reset() {}
  async dispose() {
    this.disposed = true
  }
  get isRunning() {
    return this.started && !this.disposed
  }
  get isMuted() {
    return this.muted
  }
  emit(samples: number[], rms = 0) {
    this.onFrame({ samples: new Float32Array(samples), rms })
  }
}

function adapter(): RealtimeModel {
  return {
    specificationVersion: "v4",
    provider: "fake",
    modelId: "fake",
    doCreateClientSecret: jest.fn(),
    getWebSocketConfig: ({ url }) => ({ url }),
    parseServerEvent: (raw) => raw as RealtimeServerEvent,
    serializeClientEvent: (event) => event,
    buildSessionConfig: (config) => config,
  } as RealtimeModel
}

interface Hooks {
  onOpen?(): void
  onClose?(info: { code?: number; reason?: string }): void
  onError?(error: Error): void
  onServerEvent?(event: RealtimeServerEvent): void
}

function harness(
  overrides: Partial<LiveVoiceControllerOptions> = {},
  captureConfig: { sampleRate?: number; matches?: boolean } = {}
) {
  const transport = new FakeTransport()
  const playback = new FakePlayback()
  const errors: Error[] = []
  const hooks: Hooks = {}
  let capture: FakeCapture | null = null

  const controller = createLiveVoiceController({
    session: session(),
    adapter: adapter(),
    onError: (error) => errors.push(error),
    createTransport: (options) => {
      Object.assign(hooks, options)
      return transport as never
    },
    createPlayback: (options) => {
      playback.onEnded = options.onEnded
      return playback as never
    },
    createCapture: (options) => {
      capture = new FakeCapture(
        options.onFrame,
        captureConfig.sampleRate ?? 24_000,
        captureConfig.matches ?? true
      )
      return capture as never
    },
    ...overrides,
  })

  return {
    controller,
    transport,
    playback,
    errors,
    hooks,
    getCapture: () => capture,
    /** Complete the handshake: socket open → session-update → mic. */
    async open() {
      hooks.onOpen?.()
      hooks.onServerEvent?.({ type: "session-created", raw: {} } as RealtimeServerEvent)
      hooks.onServerEvent?.({ type: "session-updated", raw: {} } as RealtimeServerEvent)
      await Promise.resolve()
      await Promise.resolve()
    },
    emitServer(event: Record<string, unknown>) {
      hooks.onServerEvent?.({ raw: {}, ...event } as RealtimeServerEvent)
    },
  }
}

const HALF_A_SECOND = Array.from({ length: 12_000 }, () => 0.2)

const event = (partial: Record<string, unknown>): RealtimeServerEvent =>
  ({ raw: {}, ...partial }) as RealtimeServerEvent

beforeEach(() => {
  trackEventMock.mockReset().mockResolvedValue(undefined)
})

describe("start", () => {
  it("dials the minted session", async () => {
    const h = harness()

    await h.controller.start()

    expect(h.transport.connected).toEqual(session())
    expect(h.controller.getSnapshot().phase).toBe("connecting")
  })

  it("does not open the microphone before the session is configured", async () => {
    const h = harness()

    await h.controller.start()

    expect(h.getCapture()).toBeNull()
  })

  it("waits for provider readiness and times out when no acknowledgement arrives", async () => {
    jest.useFakeTimers()
    const h = harness({ connectTimeoutMs: 50 })
    await h.controller.start()
    h.hooks.onOpen?.()

    const ready = h.controller.waitUntilReady()
    await jest.advanceTimersByTimeAsync(50)

    await expect(ready).rejects.toThrow("readiness timed out")
    expect(h.controller.getSnapshot().errorInfo?.code).toBe("connection-timeout")
    jest.useRealTimers()
  })

  it("sends session-update, then opens the microphone", async () => {
    const h = harness()
    await h.controller.start()

    await h.open()

    expect(h.transport.sent[0].type).toBe("session-update")
    expect(h.getCapture()?.started).toBe(true)
    expect(h.controller.getSnapshot().phase).toBe("listening")
  })

  it("records connection latency only after provider readiness", async () => {
    let now = 100
    const h = harness({ now: () => now })
    await h.controller.start()

    h.hooks.onOpen?.()
    expect(trackEventMock).not.toHaveBeenCalledWith("voice.connection.ready", expect.anything())

    now = 145
    h.emitServer(event({ type: "session-updated" }))
    await h.controller.waitUntilReady()

    expect(trackEventMock).toHaveBeenCalledWith("voice.connection.ready", {
      provider: "openai",
      durationMs: 45,
    })
  })

  it("is idempotent", async () => {
    const h = harness()

    await h.controller.start()
    await h.controller.start()

    expect(h.transport.connected).not.toBeNull()
    expect(h.transport.sent).toHaveLength(0)
  })

  it("surfaces a connect failure and tears down", async () => {
    const h = harness()
    h.transport.connect = () => {
      throw new Error("dial failed")
    }

    await expect(h.controller.start()).rejects.toThrow("dial failed")
    expect(h.errors.map((error) => error.message)).toEqual(["dial failed"])
  })

  it("surfaces a microphone failure", async () => {
    const h = harness({
      createCapture: () =>
        ({
          start: async () => {
            throw new Error("NotAllowedError")
          },
        }) as never,
    })
    await h.controller.start()

    await h.open()

    expect(h.errors.map((error) => error.message)).toEqual(["NotAllowedError"])
    expect(h.controller.getSnapshot().phase).toBe("error")
  })
})

describe("session config", () => {
  async function configFor(capabilities: Partial<LiveVoiceCapabilities>, extra = {}) {
    const h = harness({
      session: session({ capabilities: { ...CAPABILITIES, ...capabilities } }),
      instructions: "be brief",
      voice: "marin",
      ...extra,
    })
    await h.controller.start()
    await h.open()
    return (h.transport.sent[0] as { config: Record<string, unknown> }).config
  }

  it("carries instructions, voice and audio formats", async () => {
    const config = await configFor({})

    expect(config).toMatchObject({
      instructions: "be brief",
      voice: "marin",
      outputModalities: ["audio"],
      inputAudioFormat: { type: "audio/pcm", rate: 24_000 },
      outputAudioFormat: { type: "audio/pcm", rate: 24_000 },
    })
  })

  it("uses each direction's own rate when they differ", async () => {
    const config = await configFor({ inputSampleRate: 16_000, outputSampleRate: 24_000 })

    expect(config.inputAudioFormat).toEqual({ type: "audio/pcm", rate: 16_000 })
    expect(config.outputAudioFormat).toEqual({ type: "audio/pcm", rate: 24_000 })
  })

  it("uses semantic VAD for OpenAI", async () => {
    expect((await configFor({})).turnDetection).toEqual({ type: "semantic-vad" })
  })

  it("uses server VAD for the other providers", async () => {
    const h = harness({ session: session({ provider: "google" }) })
    await h.controller.start()
    await h.open()

    expect(
      (h.transport.sent[0] as { config: Record<string, unknown> }).config.turnDetection
    ).toEqual({ type: "server-vad" })
  })

  it("disables turn detection when the provider has no server VAD", async () => {
    expect((await configFor({ supportsServerVad: false })).turnDetection).toEqual({
      type: "disabled",
    })
  })

  it("omits transcription the provider cannot do", async () => {
    const config = await configFor({
      supportsInputTranscript: false,
      supportsOutputTranscript: false,
    })

    expect(config.inputAudioTranscription).toBeUndefined()
    expect(config.outputAudioTranscription).toBeUndefined()
  })

  it("advertises tools when the provider supports them", async () => {
    const tools = [{ type: "function" as const, name: "getWeather", parameters: {} }]

    expect((await configFor({}, { tools })).tools).toEqual(tools)
  })

  it("withholds tools from a provider whose tool support is dormant", async () => {
    // The capability table is the authority, not the caller.
    const tools = [{ type: "function" as const, name: "getWeather", parameters: {} }]

    expect((await configFor({ supportsTools: false }, { tools })).tools).toBeUndefined()
  })
})

describe("uplink frames", () => {
  it("locks the provider after the first captured frame is queued", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    const firstFrame = h.controller.waitUntilFirstAudioFrame()

    h.getCapture()?.emit([0, 0.1])

    await expect(firstFrame).resolves.toBeUndefined()
  })

  it("encodes and appends captured audio", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.getCapture()?.emit([0, 0.5, -0.5])

    const appends = h.transport.eventsOfType("input-audio-append")
    expect(appends).toHaveLength(1)
    expect(typeof (appends[0] as { audio: string }).audio).toBe("string")
  })

  it("resamples when the engine clamped the capture rate", async () => {
    // 48 kHz capture against a 24 kHz wire rate must halve the sample count.
    const h = harness({}, { sampleRate: 48_000, matches: false })
    await h.controller.start()
    await h.open()

    h.getCapture()?.emit(new Array(96).fill(0.25))

    const { audio } = h.transport.eventsOfType("input-audio-append")[0] as { audio: string }
    expect(atob(audio)).toHaveLength(48 * 2)
  })

  it("does not resample when the rate matched", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.getCapture()?.emit(new Array(48).fill(0.25))

    const { audio } = h.transport.eventsOfType("input-audio-append")[0] as { audio: string }
    expect(atob(audio)).toHaveLength(48 * 2)
  })
})

describe("downlink audio", () => {
  it("queues assistant audio for playback", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "QUJD" }))

    expect(h.playback.queued).toEqual(["QUJD"])
  })

  it("settles the turn when the audio completes", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.emitServer(event({ type: "audio-done", responseId: "r1", itemId: "a1" }))

    expect(h.playback.turnEnds).toBe(1)
  })

  it("records end-of-utterance to first-audio latency", async () => {
    let now = 100
    const h = harness({ now: () => now })
    await h.controller.start()
    await h.open()
    h.emitServer(event({ type: "speech-stopped" }))

    now = 135
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "QUJD" }))

    expect(trackEventMock).toHaveBeenCalledWith("voice.first-audio", {
      provider: "openai",
      eouToAudioMs: 35,
    })
  })
})

describe("barge-in", () => {
  async function speaking(playedMs: number) {
    const h = harness()
    await h.controller.start()
    await h.open()
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "QUJD" }))
    h.playback.played = playedMs
    return h
  }

  it("cuts playback the moment the user speaks", async () => {
    const h = await speaking(350)

    h.emitServer(event({ type: "speech-started" }))

    expect(h.playback.interrupts).toBe(1)
    expect(trackEventMock).toHaveBeenCalledWith("voice.interrupted", {
      provider: "openai",
      playedMs: 350,
    })
  })

  it("cancels the provider response when the user speaks", async () => {
    const h = await speaking(350)

    h.emitServer(event({ type: "speech-started" }))

    expect(h.transport.eventsOfType("response-cancel")).toEqual([{ type: "response-cancel" }])
  })

  it("truncates the provider's item to what was actually heard", async () => {
    const h = await speaking(350)

    h.emitServer(event({ type: "speech-started" }))

    expect(h.transport.eventsOfType("conversation-item-truncate")).toEqual([
      { type: "conversation-item-truncate", itemId: "a1", contentIndex: 0, audioEndMs: 350 },
    ])
  })

  it("reads the played clock before the cut rewinds it", async () => {
    // interrupt() resets playedMs; computing it after would always send 0.
    const h = await speaking(120)

    h.emitServer(event({ type: "speech-started" }))

    const [truncate] = h.transport.eventsOfType("conversation-item-truncate") as {
      audioEndMs: number
    }[]
    expect(truncate.audioEndMs).toBe(120)
  })

  it("sends no truncate when nothing had been heard yet", async () => {
    const h = await speaking(0)

    h.emitServer(event({ type: "speech-started" }))

    expect(h.transport.eventsOfType("conversation-item-truncate")).toHaveLength(0)
    expect(h.playback.interrupts).toBe(1)
  })

  it("sends no truncate when the assistant was not speaking", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    h.playback.played = 400

    h.emitServer(event({ type: "speech-started" }))

    expect(h.transport.eventsOfType("conversation-item-truncate")).toHaveLength(0)
  })

  it("does not truncate the same item twice", async () => {
    const h = await speaking(200)
    h.emitServer(event({ type: "speech-started" }))
    h.playback.played = 200

    h.emitServer(event({ type: "speech-started" }))

    expect(h.transport.eventsOfType("conversation-item-truncate")).toHaveLength(1)
  })

  it("still truncates completed generation while queued audio is playing", async () => {
    const h = await speaking(200)
    h.emitServer(event({ type: "response-done", responseId: "r1", status: "completed" }))
    h.playback.played = 200

    h.emitServer(event({ type: "speech-started" }))

    expect(h.transport.eventsOfType("conversation-item-truncate")).toHaveLength(1)
  })

  it("keeps a fully heard assistant turn when the next user turn starts", async () => {
    const h = await speaking(200)
    h.emitServer(
      event({
        type: "audio-transcript-done",
        responseId: "r1",
        itemId: "a1",
        transcript: "fully heard",
      })
    )
    expect(h.controller.getSnapshot().turns).not.toContainEqual(
      expect.objectContaining({ id: liveVoiceTurnId("1", "a1") })
    )
    h.emitServer(event({ type: "audio-done", responseId: "r1", itemId: "a1" }))
    h.playback.drain()
    h.emitServer(event({ type: "response-done", responseId: "r1", status: "completed" }))

    h.emitServer(event({ type: "speech-started" }))

    expect(h.controller.getSnapshot().turns).toContainEqual({
      id: liveVoiceTurnId("1", "a1"),
      role: "assistant",
      text: "fully heard",
    })
    expect(h.transport.eventsOfType("conversation-item-truncate")).toHaveLength(0)
  })

  it("drops a late final transcript from an interrupted response", async () => {
    const h = await speaking(80)
    h.emitServer(event({ type: "speech-started" }))

    h.emitServer(
      event({
        type: "audio-transcript-done",
        responseId: "r1",
        itemId: "a1",
        transcript: "mostly unheard",
      })
    )

    expect(h.controller.getSnapshot().turns).not.toContainEqual(
      expect.objectContaining({ id: liveVoiceTurnId("1", "a1") })
    )
  })

  it("drops a pending final transcript when barge-in happens before playback drains", async () => {
    const h = await speaking(80)
    h.emitServer(
      event({
        type: "audio-transcript-done",
        responseId: "r1",
        itemId: "a1",
        transcript: "generated but not fully heard",
      })
    )
    expect(h.controller.getSnapshot().turns).toHaveLength(0)

    h.emitServer(event({ type: "speech-started" }))
    h.playback.drain()

    expect(h.controller.getSnapshot().turns).toHaveLength(0)
  })

  it("accepts Gemini's next synthetic response after suppressing late output", async () => {
    const h = await speaking(80)
    h.emitServer(event({ type: "speech-started" }))
    h.emitServer(
      event({ type: "text-done", responseId: "r1", itemId: "a1", text: "late old turn" })
    )

    h.emitServer(event({ type: "text-done", responseId: "r2", itemId: "a2", text: "new answer" }))
    h.emitServer(event({ type: "response-done", responseId: "r2", status: "completed" }))

    expect(h.controller.getSnapshot().turns).toContainEqual({
      id: liveVoiceTurnId("1", "a2"),
      role: "assistant",
      text: "new answer",
    })
    expect(h.controller.getSnapshot().turns).not.toContainEqual(
      expect.objectContaining({ id: liveVoiceTurnId("1", "a1") })
    )
  })
})

describe("state store", () => {
  it("notifies subscribers when state changes", async () => {
    const h = harness()
    const listener = jest.fn()
    h.controller.subscribe(listener)

    await h.controller.start()

    expect(listener).toHaveBeenCalled()
  })

  it("does not notify for an event the reducer ignores", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    const listener = jest.fn()
    h.controller.subscribe(listener)

    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "QUJD" }))

    expect(listener).not.toHaveBeenCalled()
  })

  it("stops notifying after unsubscribe", async () => {
    const h = harness()
    const listener = jest.fn()
    const unsubscribe = h.controller.subscribe(listener)
    unsubscribe()

    await h.controller.start()

    expect(listener).not.toHaveBeenCalled()
  })

  it("folds transcripts into the snapshot", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.emitServer(
      event({ type: "input-transcription-completed", itemId: "u1", transcript: "hello there" })
    )

    expect(h.controller.getSnapshot().turns).toEqual([
      { id: liveVoiceTurnId("1", "u1"), role: "user", text: "hello there" },
    ])
  })
})

describe("input level store", () => {
  it("publishes at most ten level updates per second without touching session state", async () => {
    let now = 0
    const h = harness({ now: () => now })
    await h.controller.start()
    await h.open()
    const stateListener = jest.fn()
    const levelListener = jest.fn()
    h.controller.subscribe(stateListener)
    h.controller.subscribeInputLevel(levelListener)

    h.getCapture()?.emit([0.2], 0.2)
    now = 20
    h.getCapture()?.emit([0.8], 0.8)
    now = 100
    h.getCapture()?.emit([0.6], 0.6)

    expect(levelListener).toHaveBeenCalledTimes(2)
    expect(h.controller.getInputLevelSnapshot()).toBe(0.6)
    expect(stateListener).not.toHaveBeenCalled()
  })

  it("drops the meter to zero immediately when muted", async () => {
    const h = harness({ now: () => 100 })
    await h.controller.start()
    await h.open()
    h.getCapture()?.emit([0.7], 0.7)
    const listener = jest.fn()
    h.controller.subscribeInputLevel(listener)

    h.controller.setMuted(true)

    expect(h.controller.getInputLevelSnapshot()).toBe(0)
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

describe("mute", () => {
  it("mutes the microphone and clears the server buffer", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.controller.setMuted(true)

    expect(h.getCapture()?.muted).toBe(true)
    expect(h.transport.eventsOfType("input-audio-clear")).toHaveLength(1)
    expect(h.controller.getSnapshot().muted).toBe(true)
  })

  it("does not clear the buffer on unmute", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    h.controller.setMuted(true)

    h.controller.setMuted(false)

    expect(h.transport.eventsOfType("input-audio-clear")).toHaveLength(1)
    expect(h.getCapture()?.muted).toBe(false)
  })

  it("applies a mute requested before the microphone opened", async () => {
    const h = harness()
    await h.controller.start()
    h.controller.setMuted(true)

    await h.open()

    expect(h.getCapture()?.muted).toBe(true)
  })
})

describe("device switching", () => {
  it("forwards the device to the capture graph", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    await h.controller.setDevice("mic-2")

    expect(h.getCapture()?.device).toBe("mic-2")
  })

  it("is a no-op before the microphone opens", async () => {
    const h = harness()

    await expect(h.controller.setDevice("mic-2")).resolves.toBeUndefined()
  })
})

describe("teardown", () => {
  it("releases microphone, playback and socket", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    const capture = h.getCapture()

    await h.controller.stop()

    expect(capture?.disposed).toBe(true)
    expect(h.playback.stopped).toBe(true)
    expect(h.transport.closed).toEqual({ code: 1000, reason: "client ended session" })
    expect(h.controller.getSnapshot().phase).toBe("idle")
  })

  it("is safe to call repeatedly", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    await h.controller.stop()
    await expect(h.controller.stop()).resolves.toBeUndefined()
  })

  it("allows a fresh session afterwards", async () => {
    const h = harness()
    await h.controller.start()
    await h.controller.stop()

    await h.controller.start()

    expect(h.transport.connected).not.toBeNull()
  })

  it("seeds the original context again when the controller starts a fresh session", async () => {
    const h = harness({ contextTranscript: "User: previous question" })
    await h.controller.start()
    await h.open()
    await h.controller.stop()

    await h.controller.start()
    await h.open()

    expect(h.transport.eventsOfType("conversation-item-create")).toHaveLength(2)
  })

  it("rejects PII in the final session update before it reaches the transport", async () => {
    const h = harness({
      sessionConfig: {
        tools: [
          {
            type: "function",
            name: "lookup",
            description: "Send output to bob@example.com",
            parameters: {},
          },
        ],
      },
    })
    await h.controller.start()

    h.hooks.onOpen?.()
    await Promise.resolve()

    expect(h.transport.eventsOfType("session-update")).toHaveLength(0)
    expect(h.controller.getSnapshot().phase).toBe("error")
  })

  it("reports an unexpected close as an error", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.hooks.onClose?.({ code: 1006 })

    expect(h.controller.getSnapshot().phase).toBe("error")
    expect(h.controller.getSnapshot().error).toBe("Realtime connection was lost")
  })

  it("stays quiet about a close we initiated", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    await h.controller.stop()
    h.hooks.onClose?.({ code: 1000 })

    expect(h.controller.getSnapshot().phase).toBe("idle")
  })

  it("surfaces a transport error", async () => {
    const h = harness()
    await h.controller.start()

    h.hooks.onError?.(new Error("socket exploded"))

    expect(h.errors.map((error) => error.message)).toEqual(["socket exploded"])
    expect(h.controller.getSnapshot().error).toBe("socket exploded")
    expect(trackEventMock).toHaveBeenCalledWith("voice.error", {
      provider: "openai",
      code: "provider-error",
    })
  })
})

describe("same-provider recovery", () => {
  it("ignores callbacks from a transport replaced during recovery", async () => {
    const generations: Array<{ hooks: Hooks; transport: FakeTransport }> = []
    const reconnectSession = jest.fn().mockResolvedValue({
      session: session({ token: "fresh-token" }),
      adapter: adapter(),
      sessionConfig: { turnDetection: { type: "semantic-vad" } },
    })
    const h = harness({
      reconnectSession,
      sleep: async () => undefined,
      createTransport: (options) => {
        const generation = { hooks: options, transport: new FakeTransport() }
        generations.push(generation)
        return generation.transport as never
      },
    })
    await h.controller.start()
    generations[0].hooks.onOpen?.()
    generations[0].hooks.onServerEvent?.(event({ type: "session-updated" }) as RealtimeServerEvent)
    await Promise.resolve()
    h.getCapture()?.emit([0])

    generations[0].hooks.onClose?.({ code: 1006 })
    await Promise.resolve()
    await Promise.resolve()
    expect(generations).toHaveLength(2)
    generations[1].hooks.onOpen?.()
    generations[1].hooks.onServerEvent?.(event({ type: "session-updated" }) as RealtimeServerEvent)
    await Promise.resolve()

    generations[0].hooks.onError?.(new Error("stale socket error"))
    generations[0].hooks.onServerEvent?.(
      event({ type: "error", message: "stale provider error" }) as RealtimeServerEvent
    )
    generations[0].hooks.onClose?.({ code: 1006 })

    expect(reconnectSession).toHaveBeenCalledTimes(1)
    expect(h.controller.getSnapshot().phase).toBe("listening")
    expect(h.controller.getSnapshot().error).toBeUndefined()
  })

  it("returns a pre-first-frame disconnect to the initial fallback owner", async () => {
    const reconnectSession = jest.fn()
    const h = harness({ reconnectSession })
    await h.controller.start()
    await h.open()
    const firstFrame = h.controller.waitUntilFirstAudioFrame()

    h.hooks.onClose?.({ code: 1006 })

    await expect(firstFrame).rejects.toThrow("connection was lost")
    expect(reconnectSession).not.toHaveBeenCalled()
  })

  it("closes an open transport before a manual retry", async () => {
    const reconnectSession = jest.fn().mockResolvedValue({
      session: session({ token: "manual-token" }),
      adapter: adapter(),
      sessionConfig: { turnDetection: { type: "semantic-vad" } },
    })
    const h = harness({ reconnectSession, sleep: async () => undefined })
    await h.controller.start()
    await h.open()
    h.getCapture()?.emit([0])
    h.hooks.onError?.(new Error("provider overloaded"))

    const retry = h.controller.retry()
    await Promise.resolve()

    expect(h.transport.closed).toEqual({ code: 4004, reason: "manual reconnect" })
    expect(reconnectSession).toHaveBeenCalledTimes(1)
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-updated" }))
    await retry
  })

  it("re-mints the locked provider after an unexpected close", async () => {
    const reconnectSession = jest.fn().mockResolvedValue({
      session: session({ token: "fresh-token" }),
      adapter: adapter(),
      sessionConfig: { turnDetection: { type: "semantic-vad" } },
    })
    const h = harness({ reconnectSession, sleep: async () => undefined })
    await h.controller.start()
    await h.open()
    h.getCapture()?.emit([0])

    h.hooks.onClose?.({ code: 1006, reason: "network" })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(reconnectSession).toHaveBeenCalledTimes(1)
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: "reconnecting",
      reconnect: { attempt: 1, maxAttempts: 3 },
    })
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-updated" }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.controller.getSnapshot().phase).toBe("listening")
    expect(trackEventMock).toHaveBeenCalledWith("voice.reconnect", {
      provider: "openai",
      attempt: 1,
      outcome: "succeeded",
    })
  })

  it("rejects a reconnect result that tries to switch providers", async () => {
    const reconnectSession = jest.fn().mockResolvedValue({
      session: session({ provider: "google", token: "wrong-provider" }),
      adapter: adapter(),
      sessionConfig: { turnDetection: { type: "server-vad" } },
    })
    const h = harness({ reconnectSession, sleep: async () => undefined })
    await h.controller.start()
    await h.open()
    h.getCapture()?.emit([0])

    h.hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(reconnectSession).toHaveBeenCalledTimes(3)
    expect(h.controller.getSnapshot()).toMatchObject({
      phase: "error",
      error: "Realtime reconnect attempted to switch providers",
    })
  })

  it("uses the bounded 0ms, 1s, 2s retry budget", async () => {
    const reconnectSession = jest.fn().mockRejectedValue(new Error("network down"))
    const sleep = jest.fn(async () => undefined)
    const h = harness({ reconnectSession, sleep })
    await h.controller.start()
    await h.open()
    h.getCapture()?.emit([0])

    h.hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(reconnectSession).toHaveBeenCalledTimes(3)
    expect(sleep.mock.calls).toEqual([[1_000], [2_000]])
    expect(h.controller.getSnapshot().phase).toBe("error")
    expect(h.controller.getSnapshot().errorInfo?.code).toBe("network")
    expect(trackEventMock).toHaveBeenCalledWith("voice.reconnect", {
      provider: "openai",
      attempt: 1,
      outcome: "started",
    })
    expect(trackEventMock).toHaveBeenCalledWith("voice.reconnect", {
      provider: "openai",
      attempt: 3,
      outcome: "failed",
    })
  })

  it("passes Gemini's native resumption handle into the next mint", async () => {
    const reconnectSession = jest.fn().mockResolvedValue({
      session: session({ provider: "google", token: "fresh-google" }),
      adapter: adapter(),
      sessionConfig: { turnDetection: { type: "server-vad" } },
    })
    const h = harness({
      session: session({ provider: "google" }),
      reconnectSession,
      sleep: async () => undefined,
    })
    await h.controller.start()
    await h.open()
    h.getCapture()?.emit([0])
    h.emitServer(
      event({
        type: "custom",
        rawType: "sessionResumptionUpdate",
        raw: { sessionResumptionUpdate: { resumable: true, newHandle: "resume-42" } },
      })
    )

    h.emitServer(event({ type: "custom", rawType: "goAway", raw: { goAway: {} } }))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(reconnectSession).toHaveBeenCalledWith({ resumptionHandle: "resume-42" })
  })

  it("replays only completed text turns after a non-Gemini reconnect", async () => {
    const reconnectSession = jest.fn().mockResolvedValue({
      session: session({ token: "fresh-token" }),
      adapter: adapter(),
      sessionConfig: { turnDetection: { type: "semantic-vad" } },
    })
    const h = harness({ reconnectSession, sleep: async () => undefined })
    await h.controller.start()
    await h.open()
    h.getCapture()?.emit([0])
    h.emitServer(
      event({
        type: "input-transcription-completed",
        itemId: "u1",
        transcript: "finished question",
      })
    )
    h.emitServer(
      event({ type: "text-done", responseId: "r1", itemId: "a1", text: "finished answer" })
    )
    h.emitServer(event({ type: "response-done", responseId: "r1", status: "completed" }))
    h.emitServer(
      event({ type: "text-delta", responseId: "r2", itemId: "a2", delta: "unverified draft" })
    )

    h.hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-updated" }))
    await Promise.resolve()

    const replay = h.transport.eventsOfType("conversation-item-create").at(-1)
    expect(replay).toEqual({
      type: "conversation-item-create",
      item: {
        type: "text-message",
        role: "user",
        text: "User: finished question\nAssistant: finished answer",
      },
    })
    expect(JSON.stringify(replay)).not.toContain("unverified draft")
  })

  it("cancels pending recovery when the user ends the session", async () => {
    let release: (() => void) | undefined
    const reconnectSession = jest.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          release = () => reject(new Error("late failure"))
        })
    )
    const h = harness({ reconnectSession, sleep: async () => undefined })
    await h.controller.start()
    await h.open()
    h.getCapture()?.emit([0])
    h.hooks.onClose?.({ code: 1006 })
    await Promise.resolve()

    await h.controller.stop()
    release?.()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(reconnectSession).toHaveBeenCalledTimes(1)
    expect(h.controller.getSnapshot().phase).toBe("idle")
  })
})

describe("context injection", () => {
  it("seeds the conversation before the microphone opens", async () => {
    // The model has to be oriented on the user's first word, not a sentence
    // later — and the seed must land after session-update so it is interpreted
    // against the configured session.
    const h = harness({ contextTranscript: "User: what about it" })

    await h.controller.start()
    await h.open()

    expect(h.transport.sent.map((e) => e.type)).toEqual([
      "session-update",
      "conversation-item-create",
    ])
    expect(h.transport.sent[1]).toEqual({
      type: "conversation-item-create",
      item: { type: "text-message", role: "user", text: "User: what about it" },
    })
  })

  it("sends nothing when there is no history to seed", async () => {
    const h = harness()

    await h.controller.start()
    await h.open()

    expect(h.transport.eventsOfType("conversation-item-create")).toHaveLength(0)
  })
})

describe("tool calling", () => {
  const toolCall = event({
    type: "function-call-arguments-done",
    responseId: "r1",
    itemId: "i1",
    callId: "call_1",
    name: "search_notes",
    arguments: '{"q":"hi"}',
  })

  function toolHarness(execute: jest.Mock) {
    return harness({
      toolExecution: {
        sessionId: "chat-1",
        // An explicit allow keeps the approval dialog out of this test; the
        // ask path is covered in approval.test.ts.
        policy: { toolRules: { search_notes: "allow" } },
        execute,
      },
    })
  }

  it("runs the tool and returns its output", async () => {
    const execute = jest.fn(async () => ({ result: { hits: 2 } }))
    const h = toolHarness(execute)
    await h.controller.start()
    await h.open()

    h.emitServer(toolCall)
    h.emitServer(event({ type: "response-done", responseId: "r1", status: "completed" }))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ name: "search_notes", args: { q: "hi" } })
    )
    expect(h.transport.eventsOfType("conversation-item-create").at(-1)).toEqual({
      type: "conversation-item-create",
      item: {
        type: "function-call-output",
        callId: "call_1",
        name: "search_notes",
        output: '{"result":"hits: 2"}',
      },
    })
    expect(h.transport.eventsOfType("response-create")).toHaveLength(1)
    expect(trackEventMock).toHaveBeenCalledWith(
      "voice.tool.completed",
      expect.objectContaining({ provider: "openai", status: "completed" })
    )
  })

  it("honours Gemini tool-call cancellation and drops the late output", async () => {
    let releaseExecute: ((value: { result: unknown }) => void) | undefined
    const execute = jest.fn(
      () =>
        new Promise<{ result: unknown }>((resolve) => {
          releaseExecute = resolve
        })
    )
    const h = harness({
      session: session({ provider: "google" }),
      toolExecution: {
        sessionId: "chat-1",
        policy: { toolRules: { search_notes: "allow" } },
        execute,
      },
    })
    await h.controller.start()
    await h.open()
    h.emitServer(toolCall)
    await Promise.resolve()

    h.emitServer(
      event({
        type: "custom",
        rawType: "toolCallCancellation",
        raw: { toolCallCancellation: { ids: ["call_1"] } },
      })
    )
    releaseExecute?.({ result: { too: "late" } })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(h.transport.eventsOfType("conversation-item-create")).toHaveLength(0)
    expect(trackEventMock).toHaveBeenCalledWith(
      "voice.tool.completed",
      expect.objectContaining({ provider: "google", status: "cancelled" })
    )
  })

  it("answers a tool call even with no executor configured", async () => {
    // A function call left without an output stalls the model mid-conversation
    // with the microphone open, which reads as the assistant having frozen.
    const h = harness()
    await h.controller.start()
    await h.open()

    h.emitServer(toolCall)
    h.emitServer(event({ type: "response-done", responseId: "r1", status: "completed" }))

    const output = h.transport.eventsOfType("conversation-item-create").at(-1)
    expect(output).toMatchObject({
      item: { callId: "call_1", output: expect.stringContaining("not available") },
    })
    expect(h.transport.eventsOfType("response-create")).toHaveLength(1)
  })

  it("drops a tool result once the session has been stopped", async () => {
    // Its callId means nothing to whatever session comes next, and most
    // providers treat that as fatal.
    let finish: (value: { result: unknown }) => void = () => {}
    const execute = jest.fn(() => new Promise((resolve) => (finish = resolve)))
    const h = toolHarness(execute as unknown as jest.Mock)
    await h.controller.start()
    await h.open()

    h.emitServer(toolCall)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await h.controller.stop()
    finish({ result: "too late" })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(h.transport.eventsOfType("conversation-item-create")).toHaveLength(0)
  })
})

describe("ownership across awaits (hang-up races)", () => {
  /** A harness whose every transport is recorded, like a real reconnect. */
  function generationsHarness(overrides: Partial<LiveVoiceControllerOptions> = {}) {
    const generations: Array<{ hooks: Hooks; transport: FakeTransport }> = []
    const captures: FakeCapture[] = []
    const h = harness({
      sleep: async () => undefined,
      createTransport: (options) => {
        const generation = { hooks: options as Hooks, transport: new FakeTransport() }
        generations.push(generation)
        return generation.transport as never
      },
      createCapture: (options) => {
        const capture = new FakeCapture(options.onFrame)
        captures.push(capture)
        return capture as never
      },
      ...overrides,
    })
    const ready = async (index: number) => {
      generations[index].hooks.onOpen?.()
      generations[index].hooks.onServerEvent?.(
        event({ type: "session-updated" }) as RealtimeServerEvent
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    return { ...h, generations, captures, ready }
  }

  it("opens no socket and no microphone when a reconnect token arrives after hang-up", async () => {
    let releaseToken: (() => void) | undefined
    const reconnectSession = jest.fn(
      () =>
        new Promise<{
          session: PreparedRealtimeSession
          adapter: RealtimeModel
          sessionConfig: Record<string, unknown>
        }>((resolve) => {
          releaseToken = () =>
            resolve({ session: session({ token: "late" }), adapter: adapter(), sessionConfig: {} })
        })
    )
    const h = generationsHarness({ reconnectSession })
    await h.controller.start()
    await h.ready(0)
    h.captures[0].emit([0])
    h.generations[0].hooks.onClose?.({ code: 1006 })
    await Promise.resolve()
    expect(reconnectSession).toHaveBeenCalledTimes(1)

    await h.controller.stop()
    releaseToken?.()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(h.generations).toHaveLength(1)
    expect(h.captures).toHaveLength(1)
    expect(h.captures[0].disposed).toBe(true)
    expect(h.controller.getSnapshot().phase).toBe("idle")
  })

  it("closes the socket a reconnect dialled when the user hangs up before it is ready", async () => {
    const reconnectSession = jest.fn().mockResolvedValue({
      session: session({ token: "fresh" }),
      adapter: adapter(),
      sessionConfig: {},
    })
    const h = generationsHarness({ reconnectSession })
    await h.controller.start()
    await h.ready(0)
    h.captures[0].emit([0])
    h.generations[0].hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.generations).toHaveLength(2)

    await h.controller.stop()
    h.generations[1].hooks.onOpen?.()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(h.generations[1].transport.closed).toEqual({
      code: 1000,
      reason: "client ended session",
    })
    expect(h.generations[1].transport.eventsOfType("session-update")).toHaveLength(0)
    expect(h.captures).toHaveLength(1)
    expect(h.controller.getSnapshot().phase).toBe("idle")
  })

  it("releases a microphone whose start finishes after hang-up and stays stopped", async () => {
    let releaseStart: (() => void) | undefined
    const captures: FakeCapture[] = []
    const h = harness({
      createCapture: (options) => {
        const capture = new FakeCapture(options.onFrame)
        capture.start = () =>
          new Promise<void>((resolve) => {
            releaseStart = () => {
              capture.started = true
              resolve()
            }
          })
        captures.push(capture)
        return capture as never
      },
    })
    await h.controller.start()
    const ready = h.controller.waitUntilReady()
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-updated" }))
    await Promise.resolve()
    expect(captures).toHaveLength(1)

    await h.controller.stop()
    releaseStart?.()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(captures[0].disposed).toBe(true)
    expect(h.controller.getSnapshot().phase).toBe("idle")
    expect(h.errors).toEqual([])
    await expect(ready).rejects.toThrow("cancelled")
  })

  it("does not report an error when a microphone start rejects because of the hang-up", async () => {
    let rejectStart: ((error: Error) => void) | undefined
    const h = harness({
      createCapture: (options) => {
        const capture = new FakeCapture(options.onFrame)
        capture.start = () =>
          new Promise<void>((_resolve, reject) => {
            rejectStart = reject
          })
        return capture as never
      },
    })
    await h.controller.start()
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-updated" }))
    await Promise.resolve()

    await h.controller.stop()
    rejectStart?.(new Error("MicCapture was disposed while starting"))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(h.errors).toEqual([])
    expect(h.controller.getSnapshot().phase).toBe("idle")
  })
})

describe("tool holds and the user's own mute", () => {
  type Gate = { suspend(): () => void }
  const gateOf = (controller: unknown) => (controller as { gate: Gate }).gate

  it("keeps a held microphone muted through a user mute and unmute", async () => {
    // The mute button is reachable while an approval is asked for, and must not
    // reopen the microphone.
    const h = harness()
    await h.controller.start()
    await h.open()
    const release = gateOf(h.controller).suspend()
    expect(h.getCapture()?.muted).toBe(true)

    h.controller.setMuted(true)
    h.controller.setMuted(false)

    expect(h.getCapture()?.muted).toBe(true)
    release()
    expect(h.getCapture()?.muted).toBe(false)
  })

  it("drops frames that reach the controller while a hold is up", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    const release = gateOf(h.controller).suspend()

    h.getCapture()?.emit([0.1, 0.2])
    expect(h.transport.eventsOfType("input-audio-append")).toHaveLength(0)

    release()
    h.getCapture()?.emit([0.1, 0.2])
    expect(h.transport.eventsOfType("input-audio-append")).toHaveLength(1)
  })

  it("restores the user's own mute when the hold releases", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    h.controller.setMuted(true)
    const release = gateOf(h.controller).suspend()

    release()

    expect(h.getCapture()?.muted).toBe(true)
  })
})

describe("a microphone that outlives its connection", () => {
  type Gate = { suspend(): () => void }

  async function reconnecting(overrides: Partial<LiveVoiceControllerOptions> = {}) {
    const h = harness({
      reconnectSession: async () => ({
        session: session({ token: "fresh" }),
        adapter: adapter(),
        sessionConfig: {},
      }),
      sleep: async () => undefined,
      ...overrides,
    })
    await h.controller.start()
    await h.open()
    const microphone = h.getCapture()!
    return {
      ...h,
      microphone,
      async reconnect() {
        h.hooks.onClose?.({ code: 1006 })
        await new Promise((resolve) => setTimeout(resolve, 0))
        h.hooks.onOpen?.()
        h.emitServer(event({ type: "session-updated" }))
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(h.getCapture()).toBe(microphone)
        expect(h.controller.getSnapshot().phase).toBe("listening")
      },
    }
  }

  it("is open again when the connection dropped while an approval was asked for", async () => {
    const h = await reconnecting()
    h.microphone.emit([0.1])
    ;(h.controller as unknown as { gate: Gate }).gate.suspend()
    expect(h.microphone.muted).toBe(true)

    await h.reconnect()

    expect(h.microphone.muted).toBe(false)
    const before = h.transport.eventsOfType("input-audio-append").length
    h.microphone.emit([0.1])
    expect(h.transport.eventsOfType("input-audio-append")).toHaveLength(before + 1)
  })

  it("stays shut when the person muted themselves", async () => {
    const h = await reconnecting()
    h.microphone.emit([0.1])
    h.controller.setMuted(true)

    await h.reconnect()

    expect(h.microphone.muted).toBe(true)
    expect(h.controller.getSnapshot().muted).toBe(true)
  })

  it("drops a push-to-talk hold with the connection it was speaking to", async () => {
    const h = await reconnecting({ turnMode: "push-to-talk" })
    h.controller.beginPushToTalk()
    h.microphone.emit(HALF_A_SECOND)

    await h.reconnect()

    expect(h.controller.getSnapshot().pushToTalkActive).toBe(false)
    expect(h.microphone.muted).toBe(true)
    h.controller.endPushToTalk()
    expect(h.transport.eventsOfType("input-audio-commit")).toHaveLength(0)
  })
})

describe("a push-to-talk hold that is not let go of", () => {
  async function holding() {
    const h = harness({ turnMode: "push-to-talk" })
    await h.controller.start()
    await h.open()
    h.controller.beginPushToTalk()
    h.getCapture()!.emit(HALF_A_SECOND, 0.2)
    return { ...h, microphone: h.getCapture()! }
  }
  const nothingSent = (h: { transport: FakeTransport }) => {
    expect(h.transport.eventsOfType("input-audio-commit")).toHaveLength(0)
    expect(h.transport.eventsOfType("response-create")).toHaveLength(0)
    expect(h.transport.eventsOfType("input-audio-clear").length).toBeGreaterThan(0)
  }

  it("is cancelled without sending what was said", async () => {
    const h = await holding()

    h.controller.cancelPushToTalk()

    nothingSent(h)
    expect(h.microphone.muted).toBe(true)
    expect(h.controller.getInputLevelSnapshot()).toBe(0)
    expect(h.controller.getSnapshot()).toMatchObject({
      pushToTalkActive: false,
      phase: "listening",
    })
  })

  it("does not reopen the microphone after the call was paused and resumed", async () => {
    const h = await holding()

    h.controller.pauseForLifecycle("background")
    h.controller.resumeFromLifecycle()

    nothingSent(h)
    expect(h.microphone.muted).toBe(true)
    expect(h.controller.getSnapshot().pushToTalkActive).toBe(false)
  })

  it("ends with a mute, and cannot start while muted", async () => {
    const h = await holding()

    h.controller.setMuted(true)
    nothingSent(h)
    h.controller.beginPushToTalk()
    expect(h.controller.getSnapshot().pushToTalkActive).toBe(false)
    h.controller.setMuted(false)

    expect(h.microphone.muted).toBe(true)
  })

  it("ends when the person switches to hands-free", async () => {
    const h = await holding()

    h.controller.setTurnMode("vad")

    nothingSent(h)
    expect(h.controller.getSnapshot()).toMatchObject({ turnMode: "vad", pushToTalkActive: false })
    expect(h.microphone.muted).toBe(false)
  })
})

it("does not commit a tap too short to be speech, which providers refuse", async () => {
  const h = harness({ turnMode: "push-to-talk" })
  await h.controller.start()
  await h.open()

  h.controller.beginPushToTalk()
  h.getCapture()!.emit(HALF_A_SECOND.slice(0, 480))
  h.controller.endPushToTalk()

  expect(h.transport.eventsOfType("input-audio-commit")).toHaveLength(0)
  expect(h.controller.getSnapshot().phase).toBe("listening")
})

describe("one response at a time", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
  const created = (responseId: string) => event({ type: "response-created", responseId })
  const done = (responseId: string, status = "completed") =>
    event({ type: "response-done", responseId, status })

  /** A call whose tool was asked for by a response that ended, and still runs. */
  async function toolRunning(overrides: Partial<LiveVoiceControllerOptions> = {}) {
    let finish: (result: { result: string }) => void = () => undefined
    const h = harness({
      toolExecution: {
        sessionId: "s1",
        policy: { alwaysAllowTools: ["search"] },
        execute: () => new Promise((resolve) => (finish = resolve)),
      },
      ...overrides,
    })
    await h.controller.start()
    await h.open()
    h.emitServer(created("r1"))
    h.emitServer(
      event({
        type: "function-call-arguments-done",
        responseId: "r1",
        itemId: "i1",
        callId: "c1",
        name: "search",
        arguments: "{}",
      })
    )
    h.emitServer(done("r1"))
    await settle()
    return {
      ...h,
      async finishTool() {
        finish({ result: "found" })
        await settle()
      },
      asked: () => h.transport.eventsOfType("response-create").length,
    }
  }

  it("asks to go on with a tool result once the answer being given has ended", async () => {
    const h = await toolRunning()
    h.emitServer(created("r2"))

    await h.finishTool()
    expect(h.transport.eventsOfType("conversation-item-create")).toHaveLength(1)
    expect(h.asked()).toBe(0)

    h.emitServer(done("r2"))
    expect(h.asked()).toBe(1)
    h.emitServer(created("r3"))
    h.emitServer(done("r3"))
    expect(h.asked()).toBe(1)
  })

  it("leaves a result that lands while the person speaks to the reply they get", async () => {
    const h = await toolRunning()
    h.emitServer(event({ type: "speech-started" }))

    await h.finishTool()
    h.emitServer(event({ type: "speech-stopped" }))
    h.emitServer(created("r2"))
    h.emitServer(done("r2"))

    expect(h.asked()).toBe(0)
  })

  it("asks after all when the person takes their hold back", async () => {
    const h = await toolRunning({ turnMode: "push-to-talk" })
    h.controller.beginPushToTalk()
    await h.finishTool()
    expect(h.asked()).toBe(0)

    h.controller.cancelPushToTalk()

    expect(h.asked()).toBe(1)
  })

  it("stops an answer that begins while the person holds to say more", async () => {
    const h = await toolRunning({ turnMode: "push-to-talk" })
    h.controller.beginPushToTalk()
    h.emitServer(created("r2"))

    expect(h.transport.eventsOfType("response-cancel")).toHaveLength(1)
    expect(h.controller.getSnapshot()).toMatchObject({ phase: "speaking", pushToTalkActive: true })

    h.getCapture()!.emit(HALF_A_SECOND)
    h.controller.endPushToTalk()
    expect(h.asked()).toBe(1)
  })

  it("asks again for a result that came after the reply was asked for", async () => {
    const h = await toolRunning({ turnMode: "push-to-talk" })
    h.controller.beginPushToTalk()
    h.getCapture()!.emit(HALF_A_SECOND)
    h.controller.endPushToTalk()
    expect(h.asked()).toBe(1)

    await h.finishTool()
    h.emitServer(created("r2"))
    expect(h.asked()).toBe(1)

    h.emitServer(done("r2"))
    expect(h.asked()).toBe(2)
  })

  it("asks after the reply for a result that came when the person had finished", async () => {
    const h = await toolRunning()
    h.emitServer(event({ type: "speech-started" }))
    h.emitServer(event({ type: "speech-stopped" }))
    await h.finishTool()
    h.emitServer(created("r2"))
    expect(h.asked()).toBe(0)

    h.emitServer(done("r2"))
    expect(h.asked()).toBe(1)
  })

  it.each([
    ["mutes", (h: ReturnType<typeof harness>) => h.controller.setMuted(true)],
    [
      "changes to push to talk",
      (h: ReturnType<typeof harness>) => h.controller.setTurnMode("push-to-talk"),
    ],
    [
      "leaves the app",
      (h: ReturnType<typeof harness>) => h.controller.pauseForLifecycle("background"),
    ],
  ])("asks for the result when the person %s in the middle of a sentence", async (_, leave) => {
    const h = await toolRunning()
    h.emitServer(event({ type: "speech-started" }))
    leave(h)

    await h.finishTool()
    expect(h.asked()).toBe(1)
  })

  it.each(["off", "confirm"] as const)(
    "asks for the result after a sound that did not interrupt (%s)",
    async (interruptionMode) => {
      const h = await toolRunning({ interruptionMode })
      h.emitServer(created("r2"))
      h.emitServer(event({ type: "speech-started" }))
      h.emitServer(event({ type: "speech-stopped" }))
      h.emitServer(done("r2"))

      await h.finishTool()
      expect(h.asked()).toBe(1)
    }
  )

  it("answers two quick holds with one reply, to both", async () => {
    const h = harness({ turnMode: "push-to-talk" })
    await h.controller.start()
    await h.open()
    const types = () => h.transport.sent.map(({ type }) => type)
    const hold = () => {
      h.controller.beginPushToTalk()
      h.getCapture()!.emit(HALF_A_SECOND)
      h.controller.endPushToTalk()
    }
    hold()
    hold()
    expect(h.transport.eventsOfType("input-audio-commit")).toHaveLength(2)
    expect(h.transport.eventsOfType("response-create")).toHaveLength(1)

    h.emitServer(created("r1"))
    expect(types().slice(-2)).toEqual(["response-cancel", "response-create"])
    h.emitServer(done("r1", "cancelled"))
    h.emitServer(created("r2"))
    h.emitServer(done("r2"))
    expect(h.transport.eventsOfType("response-create")).toHaveLength(2)
  })

  it("asks once for two messages typed in a row", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    h.controller.sendTextMessage("first")
    h.controller.sendTextMessage("second")

    expect(h.transport.eventsOfType("conversation-item-create")).toHaveLength(2)
    expect(h.transport.eventsOfType("response-create")).toHaveLength(1)
  })

  it("survives a refused request and repeats it when the answer in its way ends", async () => {
    const h = harness({ turnMode: "push-to-talk" })
    await h.controller.start()
    await h.open()
    h.emitServer(created("r1"))
    h.controller.beginPushToTalk()
    h.getCapture()!.emit(HALF_A_SECOND)
    h.controller.endPushToTalk()

    // The provider was not done with stopping the first answer.
    h.emitServer(
      event({
        type: "error",
        code: "conversation_already_has_active_response",
        message: "Conversation already has an active response in progress: r1.",
      })
    )
    expect(h.controller.getSnapshot().phase).toBe("thinking")
    expect(h.transport.eventsOfType("response-create")).toHaveLength(1)

    h.emitServer(done("r1", "cancelled"))
    expect(h.transport.eventsOfType("response-create")).toHaveLength(2)
  })

  it("can ask again after a request that failed", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    h.controller.sendTextMessage("first")
    h.emitServer(event({ type: "error", message: "Rate limit reached" }))
    h.controller.sendTextMessage("second")

    expect(h.transport.eventsOfType("response-create")).toHaveLength(2)
  })

  it("lets a provider that goes on by itself do so, and still ends a typed turn", async () => {
    const h = await toolRunning({
      session: session({ capabilities: { ...CAPABILITIES, repliesOnRequest: false } }),
    })
    await h.finishTool()
    expect(h.transport.eventsOfType("conversation-item-create")).toHaveLength(1)
    expect(h.asked()).toBe(0)

    h.controller.sendTextMessage("first")
    h.controller.sendTextMessage("second")
    expect(h.asked()).toBe(2)
  })

  it("goes on after an approval, although asking cut the response short", async () => {
    let approve: (answer: { approved: boolean }) => void = () => undefined
    const h = harness({
      toolExecution: {
        sessionId: "s1",
        policy: {},
        approvals: {
          decide: ({ onPrompt }) => {
            onPrompt()
            return new Promise((resolve) => (approve = resolve))
          },
          cancel: () => undefined,
        },
        execute: async () => ({ result: "found" }),
      },
    })
    await h.controller.start()
    await h.open()
    h.emitServer(created("r1"))
    h.emitServer(
      event({
        type: "function-call-arguments-done",
        responseId: "r1",
        itemId: "i1",
        callId: "c1",
        name: "search",
        arguments: "{}",
      })
    )
    expect(h.transport.eventsOfType("response-cancel")).toHaveLength(1)
    expect(h.controller.getSnapshot().microphoneHeld).toBe(true)
    h.emitServer(done("r1", "cancelled"))

    approve({ approved: true })
    await settle()
    expect(h.controller.getSnapshot().microphoneHeld).toBe(false)

    expect(h.transport.eventsOfType("conversation-item-create")).toHaveLength(1)
    expect(h.transport.eventsOfType("response-create")).toHaveLength(1)
  })
})

describe("turn identity across reconnects", () => {
  it("keeps an utterance from before a reconnect when the new socket reuses its item id", async () => {
    const generations: Array<{ hooks: Hooks; transport: FakeTransport }> = []
    const reconnectSession = jest.fn().mockResolvedValue({
      session: session({ provider: "google", token: "fresh" }),
      adapter: adapter(),
      sessionConfig: {},
    })
    const h = harness({
      session: session({ provider: "google" }),
      reconnectSession,
      sleep: async () => undefined,
      createTransport: (options) => {
        const generation = { hooks: options as Hooks, transport: new FakeTransport() }
        generations.push(generation)
        return generation.transport as never
      },
    })
    await h.controller.start()
    generations[0].hooks.onOpen?.()
    generations[0].hooks.onServerEvent?.(event({ type: "session-created" }) as RealtimeServerEvent)
    await Promise.resolve()
    h.getCapture()?.emit([0])
    generations[0].hooks.onServerEvent?.(
      event({
        type: "input-transcription-completed",
        itemId: "google-input-0",
        transcript: "before reconnect",
      }) as RealtimeServerEvent
    )

    generations[0].hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    generations[1].hooks.onOpen?.()
    generations[1].hooks.onServerEvent?.(event({ type: "session-created" }) as RealtimeServerEvent)
    await new Promise((resolve) => setTimeout(resolve, 0))
    generations[1].hooks.onServerEvent?.(
      event({
        type: "input-transcription-completed",
        itemId: "google-input-0",
        transcript: "after reconnect",
      }) as RealtimeServerEvent
    )

    expect(h.controller.getSnapshot().turns.map((turn) => turn.text)).toEqual([
      "before reconnect",
      "after reconnect",
    ])
  })

  it("truncates with the provider's own item id while removing the scoped turn", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    h.emitServer(event({ type: "response-created", responseId: "r1" }))
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "AAAA" }))
    h.playback.played = 300

    h.emitServer(event({ type: "speech-started" }))

    expect(h.transport.eventsOfType("conversation-item-truncate").at(-1)).toMatchObject({
      itemId: "a1",
      audioEndMs: 300,
    })
  })
})

describe("conversation seed after a reconnect", () => {
  async function reconnectedHarness(
    provider: "openai" | "google",
    options: { handle?: string; turnsBeforeHandle?: number } = {}
  ) {
    const reconnectSession = jest.fn().mockResolvedValue({
      session: session({ provider, token: "fresh" }),
      adapter: adapter(),
      sessionConfig: {},
    })
    const h = harness({
      session: session({ provider }),
      reconnectSession,
      sleep: async () => undefined,
      contextTranscript: "Earlier chat: who won",
    })
    const readyEvent = provider === "google" ? "session-created" : "session-updated"
    await h.controller.start()
    h.hooks.onOpen?.()
    h.emitServer(event({ type: readyEvent }))
    await Promise.resolve()
    h.getCapture()?.emit([0])
    const say = (id: string, text: string) =>
      h.emitServer(event({ type: "input-transcription-completed", itemId: id, transcript: text }))
    say("u1", "first live turn")
    if (options.handle) {
      h.emitServer(
        event({
          type: "custom",
          rawType: "sessionResumptionUpdate",
          raw: { sessionResumptionUpdate: { resumable: true, newHandle: options.handle } },
        })
      )
    }
    say("u2", "after the checkpoint")
    // A non-resumable update must not discard the earlier checkpoint.
    h.emitServer(
      event({
        type: "custom",
        rawType: "sessionResumptionUpdate",
        raw: { sessionResumptionUpdate: { resumable: false } },
      })
    )
    const seedsBefore = h.transport.eventsOfType("conversation-item-create").length

    h.hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.hooks.onOpen?.()
    h.emitServer(event({ type: readyEvent }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const seeds = h.transport
      .eventsOfType("conversation-item-create")
      .slice(seedsBefore)
      .map((seed) => (seed as { item: { text: string } }).item.text)
    return { h, reconnectSession, seeds }
  }

  it("re-sends the original chat context and the live turns to a fresh non-Gemini session", async () => {
    const { seeds } = await reconnectedHarness("openai")

    expect(seeds).toEqual([
      "Earlier chat: who won",
      "User: first live turn\nUser: after the checkpoint",
    ])
  })

  it("re-sends the original chat context to Gemini when it reconnects without a handle", async () => {
    const { seeds, reconnectSession } = await reconnectedHarness("google")

    expect(reconnectSession).toHaveBeenCalledWith({ resumptionHandle: undefined })
    expect(seeds).toEqual([
      "Earlier chat: who won",
      "User: first live turn\nUser: after the checkpoint",
    ])
  })

  it("replays only the turns newer than the checkpoint when Gemini resumes by handle", async () => {
    const { seeds, reconnectSession } = await reconnectedHarness("google", { handle: "h-1" })

    expect(reconnectSession).toHaveBeenCalledWith({ resumptionHandle: "h-1" })
    expect(seeds).toEqual(["User: after the checkpoint"])
  })

  it("resumes by handle only on the first attempt and reconnects cold after it fails", async () => {
    const reconnectSession = jest
      .fn()
      .mockRejectedValueOnce(new Error("handle refused"))
      .mockResolvedValue({
        session: session({ provider: "google", token: "fresh" }),
        adapter: adapter(),
        sessionConfig: {},
      })
    const h = harness({
      session: session({ provider: "google" }),
      reconnectSession,
      sleep: async () => undefined,
    })
    await h.controller.start()
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-created" }))
    await Promise.resolve()
    h.getCapture()?.emit([0])
    h.emitServer(
      event({
        type: "custom",
        rawType: "sessionResumptionUpdate",
        raw: { sessionResumptionUpdate: { resumable: true, newHandle: "h-1" } },
      })
    )

    h.hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(reconnectSession.mock.calls).toEqual([
      [{ resumptionHandle: "h-1" }],
      [{ resumptionHandle: undefined }],
    ])
  })
})

describe("audit regressions (AV01-AV04, AV06, AV17, BV07, BV09, BV10, BV16, BV17, BV22, BV24)", () => {
  it("immediately tears down capture and stops uplink on a terminal authentication error (AV01)", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()
    const capture = h.getCapture()!
    capture.emit([0.2, 0.3])
    const sendsBefore = h.transport.eventsOfType("input-audio-append").length

    h.emitServer(event({ type: "error", message: "HTTP 401 unauthorized api key" }))

    expect(h.controller.getSnapshot().phase).toBe("error")
    expect(h.controller.getSnapshot().errorInfo).toMatchObject({
      code: "authentication",
      retryable: false,
    })
    expect(capture.disposed).toBe(true)

    // Even if a late frame fires, it must not reach the transport.
    capture.emit([0.4, 0.5])
    expect(h.transport.eventsOfType("input-audio-append")).toHaveLength(sendsBefore)
  })

  it("does not show listening on OpenAI session-created and times out when no first audio frame arrives (AV02)", async () => {
    jest.useFakeTimers()
    try {
      const h = harness({ firstAudioFrameTimeoutMs: 500 })
      await h.controller.start()
      h.hooks.onOpen?.()
      h.emitServer(event({ type: "session-created", sessionId: "s1" }))
      expect(h.controller.getSnapshot().phase).toBe("connecting")

      h.emitServer(event({ type: "session-updated" }))
      await Promise.resolve()
      await Promise.resolve()
      expect(h.controller.getSnapshot().phase).toBe("listening")

      const firstFrame = h.controller.waitUntilFirstAudioFrame()
      await jest.advanceTimersByTimeAsync(500)
      await expect(firstFrame).rejects.toThrow(/first audio frame timed out/)
    } finally {
      jest.useRealTimers()
    }
  })

  it("interrupts old playback on disconnect and blocks uplink frames until replacement ACK (AV03)", async () => {
    const generations: Array<{ transport: FakeTransport; hooks: LiveVoiceTransportOptions }> = []
    const h = harness({
      createTransport: (opts) => {
        const t = new FakeTransport()
        generations.push({ transport: t, hooks: opts })
        return t as unknown as LiveVoiceTransport
      },
      reconnectSession: jest.fn(async () => ({
        session: session({ token: "fresh" }),
        adapter: adapter(),
        sessionConfig: {},
      })),
      sleep: async () => undefined,
    })
    await h.controller.start()
    generations[0].hooks.onOpen?.()
    generations[0].hooks.onServerEvent?.(event({ type: "session-updated" }))
    await Promise.resolve()
    h.getCapture()?.emit([0.1])

    // Assistant starts playing and sends final transcript awaiting playback drain.
    generations[0].hooks.onServerEvent?.(
      event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "AAAA" })
    )
    generations[0].hooks.onServerEvent?.(
      event({
        type: "audio-transcript-done",
        responseId: "r1",
        itemId: "a1",
        transcript: "stale reply",
      })
    )

    // Disconnect before playback drains: playback must be interrupted and stale final dropped.
    generations[0].hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(h.playback.interrupts).toBeGreaterThanOrEqual(1)
    h.playback.drain()
    expect(h.controller.getSnapshot().turns).toEqual([])

    // Replacement socket opened, NOT yet ACKed -> uplink frames must not be sent yet.
    generations[1].hooks.onOpen?.()
    h.getCapture()?.emit([0.2, 0.3])
    expect(generations[1].transport.eventsOfType("input-audio-append")).toHaveLength(0)
  })

  it("keeps a cancelled response dead even after a newer response starts (AV04)", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.emitServer(event({ type: "response-created", responseId: "r1" }))
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "AAAA" }))
    h.emitServer(event({ type: "speech-started" }))

    // New response r2 begins.
    h.emitServer(event({ type: "response-created", responseId: "r2" }))
    // Out-of-order late audio & final transcript from cancelled r1 arrive after r2 started.
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "BBBB" }))
    h.emitServer(
      event({
        type: "audio-transcript-done",
        responseId: "r1",
        itemId: "a1",
        transcript: "resurrected r1",
      })
    )

    expect(h.playback.queued).toEqual(["AAAA"])
    expect(h.controller.getSnapshot().turns).toEqual([])
  })

  it("keeps phase in responding until local playback drains after response-done (BV07)", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.emitServer(event({ type: "response-created", responseId: "r1" }))
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "AAAA" }))
    h.emitServer(event({ type: "response-done", responseId: "r1", status: "completed" }))

    expect(h.controller.getSnapshot().phase).toBe("responding")

    h.playback.drain()
    expect(h.controller.getSnapshot().phase).toBe("listening")
  })

  it("replays revised earlier turns as well as new turns on Gemini handle resume (BV09)", async () => {
    const reconnectSession = jest.fn(async () => ({
      session: session({ provider: "google", token: "fresh" }),
      adapter: adapter(),
      sessionConfig: {},
    }))
    const h = harness({
      session: session({ provider: "google" }),
      reconnectSession,
      sleep: async () => undefined,
    })
    await h.controller.start()
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-created" }))
    await Promise.resolve()
    h.getCapture()?.emit([0])

    // u1 lands, checkpoint is recorded, then u1 is revised and u2 is added.
    h.emitServer(
      event({ type: "input-transcription-completed", itemId: "u1", transcript: "first" })
    )
    h.emitServer(
      event({
        type: "custom",
        rawType: "sessionResumptionUpdate",
        raw: { sessionResumptionUpdate: { resumable: true, newHandle: "h-rev" } },
      })
    )
    h.emitServer(
      event({ type: "input-transcription-completed", itemId: "u1", transcript: "first revised" })
    )
    h.emitServer(
      event({ type: "input-transcription-completed", itemId: "u2", transcript: "second" })
    )
    const seedsBefore = h.transport.eventsOfType("conversation-item-create").length

    h.hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-created" }))
    await new Promise((resolve) => setTimeout(resolve, 0))

    const seeds = h.transport
      .eventsOfType("conversation-item-create")
      .slice(seedsBefore)
      .map((s) => (s as { item: { text: string } }).item.text)
    expect(seeds).toEqual(["User: first revised\nUser: second"])
  })

  it("redacts what only shows when the turns stand side by side", async () => {
    const h = harness({
      reconnectSession: async () => ({
        session: session({ token: "fresh" }),
        adapter: adapter(),
        sessionConfig: {},
      }),
      sleep: async () => undefined,
    })
    await h.controller.start()
    await h.open()
    h.getCapture()?.emit([0])

    h.emitServer(
      event({
        type: "input-transcription-completed",
        itemId: "u1",
        transcript: "what is my passport number?",
      })
    )
    h.emitServer(
      event({ type: "input-transcription-completed", itemId: "u2", transcript: "E12345678" })
    )
    const seedsBefore = h.transport.eventsOfType("conversation-item-create").length

    h.hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-updated" }))
    await new Promise((resolve) => setTimeout(resolve, 0))

    const seeds = JSON.stringify(
      h.transport.eventsOfType("conversation-item-create").slice(seedsBefore)
    )
    expect(seeds).toContain("what is my passport number?")
    expect(seeds).not.toContain("E12345678")
  })

  it("enforces turn and character limits during cold reconnect seeding (BV10)", async () => {
    const reconnectSession = jest.fn(async () => ({
      session: session({ token: "fresh" }),
      adapter: adapter(),
      sessionConfig: {},
    }))
    const h = harness({
      contextLimits: { turnLimit: 12, characterLimit: 16_000 },
      reconnectSession,
      sleep: async () => undefined,
    })
    await h.controller.start()
    await h.open()
    h.getCapture()?.emit([0])

    for (let i = 0; i < 32; i += 1) {
      h.emitServer(
        event({
          type: "input-transcription-completed",
          itemId: `u${i}`,
          transcript: `turn-${i}-${"x".repeat(1200)}`,
        })
      )
    }
    const seedsBefore = h.transport.eventsOfType("conversation-item-create").length

    h.hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-updated" }))
    await new Promise((resolve) => setTimeout(resolve, 0))

    const seeds = h.transport
      .eventsOfType("conversation-item-create")
      .slice(seedsBefore)
      .map((s) => (s as { item: { text: string } }).item.text)
    expect(seeds).toHaveLength(1)
    expect(seeds[0].length).toBeLessThanOrEqual(16_000)
    expect(seeds[0]).toContain("turn-31-")
    expect(seeds[0]).not.toContain("turn-0-")
    expect(h.controller.getSnapshot().contextTruncated).toBe(true)
  })

  it("surfaces a failed response-done without archiving a partial reply (BV16)", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.emitServer(event({ type: "response-created", responseId: "r1" }))
    h.emitServer(
      event({
        type: "audio-transcript-done",
        responseId: "r1",
        itemId: "a1",
        transcript: "half failed answer",
      })
    )
    h.emitServer(
      event({
        type: "response-done",
        responseId: "r1",
        status: "failed",
        raw: { response: { status_details: { error: { message: "synthesis failed" } } } },
      })
    )

    expect(h.controller.getSnapshot().phase).toBe("error")
    expect(h.controller.getSnapshot().errorInfo?.retryable).toBe(true)
    expect(h.controller.getSnapshot().turns).toEqual([])
  })

  it("records Gemini first-audio latency from voiceActivity ACTIVITY_END events (BV17)", async () => {
    let clock = 1_000
    const h = harness({
      session: session({ provider: "google" }),
      now: () => clock,
    })
    await h.controller.start()
    h.hooks.onOpen?.()
    h.emitServer(event({ type: "session-created" }))
    await Promise.resolve()

    clock = 1_200
    h.emitServer(
      event({
        type: "custom",
        rawType: "voiceActivity",
        raw: { voiceActivity: { voiceActivityType: "ACTIVITY_END" } },
      })
    )
    clock = 1_450
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "AAAA" }))

    expect(trackEventMock).toHaveBeenCalledWith("voice.first-audio", {
      provider: "google",
      eouToAudioMs: 250,
    })
  })

  it("skips response-cancel on barge-in after remote inference already completed and ignores benign cancel errors (BV24)", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    h.emitServer(event({ type: "response-created", responseId: "r1" }))
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "AAAA" }))
    h.emitServer(event({ type: "response-done", responseId: "r1", status: "completed" }))
    h.playback.played = 150

    // User speaks while local playback still drains, after remote generation ended.
    h.emitServer(event({ type: "speech-started" }))
    expect(h.transport.eventsOfType("response-cancel")).toHaveLength(0)
    expect(h.transport.eventsOfType("conversation-item-truncate")).toHaveLength(1)

    // Even if a benign response_cancel_not_active error arrives over an open socket, stay healthy.
    h.emitServer(
      event({
        type: "error",
        code: "response_cancel_not_active",
        message: "Cancellation failed: no active response found",
      })
    )
    expect(h.controller.getSnapshot().phase).not.toBe("error")
  })

  it("surfaces a retryable device error and zeroes inputLevel when the mic track ends unexpectedly (BV22)", async () => {
    let onTrackEnded: (() => void) | undefined
    let createdCapture: FakeCapture | null = null
    const h = harness({
      createCapture: (opts) => {
        onTrackEnded = opts.onTrackEnded
        createdCapture = new FakeCapture(opts.onFrame, opts.sampleRate, true)
        return createdCapture as unknown as MicCapture
      },
    })
    await h.controller.start()
    await h.open()
    createdCapture!.emit([0.8], 0.8)
    expect(h.controller.getInputLevelSnapshot()).toBe(0.8)

    onTrackEnded?.()
    expect(h.controller.getInputLevelSnapshot()).toBe(0)
    expect(h.controller.getSnapshot().phase).toBe("error")
    expect(h.controller.getSnapshot().errorInfo).toMatchObject({
      code: "device-unavailable",
      retryable: true,
    })

    // Switching device recovers back to listening.
    await h.controller.setDevice("mic-2")
    expect(h.controller.getSnapshot().phase).toBe("listening")
  })

  it("cancels in-flight tools on a failed reconnect attempt so results never leak onto the next socket (AV06)", async () => {
    const generations: Array<{ transport: FakeTransport; hooks: LiveVoiceTransportOptions }> = []
    let finishTool: ((res: { result: string }) => void) | undefined
    const execute = jest.fn(
      () =>
        new Promise<{ result: string }>((resolve) => {
          finishTool = resolve
        })
    )
    const h = harness({
      createTransport: (opts) => {
        const t = new FakeTransport()
        generations.push({ transport: t, hooks: opts })
        return t as unknown as LiveVoiceTransport
      },
      toolExecution: {
        sessionId: "s1",
        policy: { alwaysAllowTools: ["search"] },
        execute,
      },
      tools: [{ type: "function", name: "search", parameters: {} } as never],
      reconnectSession: jest.fn(async () => ({
        session: session({ token: "fresh" }),
        adapter: adapter(),
        sessionConfig: {},
      })),
      sleep: async () => undefined,
    })
    await h.controller.start()
    generations[0].hooks.onOpen?.()
    generations[0].hooks.onServerEvent?.(event({ type: "session-updated" }))
    await Promise.resolve()
    h.getCapture()?.emit([0.1])

    // Start a tool call on connection 0, then drop connection 0 before it finishes.
    generations[0].hooks.onServerEvent?.(
      event({
        type: "function-call-arguments-done",
        responseId: "r1",
        itemId: "i1",
        callId: "call-stale",
        name: "search",
        arguments: "{}",
      })
    )
    await Promise.resolve()
    expect(execute).toHaveBeenCalledTimes(1)

    generations[0].hooks.onClose?.({ code: 1006 })
    await new Promise((resolve) => setTimeout(resolve, 0))
    generations[1].hooks.onOpen?.()
    generations[1].hooks.onServerEvent?.(event({ type: "session-updated" }))
    await Promise.resolve()

    // Old tool resolves after connection 1 is live -> must NOT send output/continue to connection 1!
    finishTool?.({ result: "late" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(generations[1].transport.eventsOfType("conversation-item-create")).toEqual([])
    expect(generations[1].transport.eventsOfType("response-create")).toEqual([])
  })

  it("emits at most one response-create for batched tools in one response and suppresses continuation after barge-in (AV17)", async () => {
    const resolvers: Array<(res: { result: string }) => void> = []
    const execute = jest.fn(
      () =>
        new Promise<{ result: string }>((resolve) => {
          resolvers.push(resolve)
        })
    )
    const h = harness({
      toolExecution: {
        sessionId: "s1",
        policy: { alwaysAllowTools: ["t1", "t2"] },
        execute,
      },
      tools: [
        { type: "function", name: "t1", parameters: {} } as never,
        { type: "function", name: "t2", parameters: {} } as never,
      ],
    })
    await h.controller.start()
    await h.open()

    // Response r1 emits t1, t1 completes BEFORE t2 arrives and BEFORE response-done.
    h.emitServer(event({ type: "response-created", responseId: "r1" }))
    h.emitServer(
      event({
        type: "function-call-arguments-done",
        responseId: "r1",
        itemId: "i1",
        callId: "c1",
        name: "t1",
        arguments: "{}",
      })
    )
    await Promise.resolve()
    resolvers[0]({ result: "one" })
    await Promise.resolve()
    // Must wait for response-done before asking for continuation!
    expect(h.transport.eventsOfType("response-create")).toHaveLength(0)

    h.emitServer(
      event({
        type: "function-call-arguments-done",
        responseId: "r1",
        itemId: "i2",
        callId: "c2",
        name: "t2",
        arguments: "{}",
      })
    )
    h.emitServer(event({ type: "response-done", responseId: "r1", status: "completed" }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    resolvers[1]({ result: "two" })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(h.transport.eventsOfType("response-create")).toHaveLength(1)
  })
})

describe("LiveVoiceController product feature gaps (PG1, PG3, PG4, PG5)", () => {
  it("sends mid-call typed text messages and respects supportsTextInput=false (PG1)", async () => {
    const h = harness()
    await h.controller.start()
    await h.open()

    const sent = h.controller.sendTextMessage("Check the deploy logs please")
    expect(sent).toBe(true)
    expect(h.controller.getSnapshot().turns).toEqual([
      expect.objectContaining({ role: "user", text: "Check the deploy logs please" }),
    ])
    expect(h.controller.getSnapshot().phase).toBe("thinking")
    expect(h.transport.eventsOfType("conversation-item-create")).toEqual([
      {
        type: "conversation-item-create",
        item: { type: "text-message", role: "user", text: "Check the deploy logs please" },
      },
    ])
    expect(h.transport.eventsOfType("response-create")).toEqual([{ type: "response-create" }])

    // Provider without text input support (e.g. Doubao) rejects cleanly.
    const noText = harness({
      session: session({
        capabilities: { ...CAPABILITIES, supportsTextInput: false },
      }),
    })
    await noText.controller.start()
    await noText.open()
    expect(noText.controller.sendTextMessage("blocked")).toBe(false)
    expect(noText.transport.eventsOfType("conversation-item-create")).toEqual([])
  })

  it("supports push-to-talk gating, commit, and response-create on release (PG3)", async () => {
    const h = harness({ turnMode: "push-to-talk" })
    await h.controller.start()
    await h.open()
    const cap = h.getCapture()!

    // Muted while PTT is not held
    expect(cap.isMuted).toBe(true)
    cap.emit([0.2, 0.2], 0.2)
    expect(h.transport.eventsOfType("input-audio-append")).toHaveLength(0)

    // Hold PTT -> unmutes and streams frames
    h.controller.beginPushToTalk()
    expect(cap.isMuted).toBe(false)
    expect(h.controller.getSnapshot().pushToTalkActive).toBe(true)
    cap.emit(HALF_A_SECOND, 0.2)
    expect(h.transport.eventsOfType("input-audio-append")).toHaveLength(1)

    // Release PTT -> mutes, commits audio, requests response
    h.controller.endPushToTalk()
    expect(cap.isMuted).toBe(true)
    expect(h.controller.getSnapshot().pushToTalkActive).toBe(false)
    expect(h.controller.getSnapshot().phase).toBe("thinking")
    expect(h.transport.eventsOfType("input-audio-commit")).toHaveLength(1)
    expect(h.transport.eventsOfType("response-create")).toHaveLength(1)
  })

  it("soft-pauses on confirm interruption mode and auto-resumes on backchannels or brief noise (PG3)", async () => {
    let paused = false
    let resumed = 0
    const h = harness({
      interruptionMode: "confirm",
      interruptionConfirmMs: 500,
      createPlayback: (opts) => {
        const pb = new FakePlayback()
        pb.onEnded = opts.onEnded
        return Object.assign(pb, {
          pause: () => {
            paused = true
          },
          resume: () => {
            paused = false
            resumed += 1
          },
        }) as unknown as ReturnType<NonNullable<LiveVoiceControllerOptions["createPlayback"]>>
      },
    })
    await h.controller.start()
    await h.open()

    h.emitServer(event({ type: "response-created", responseId: "r1" }))
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "AAAA" }))
    h.emitServer(
      event({
        type: "audio-transcript-delta",
        responseId: "r1",
        itemId: "a1",
        delta: "Working on it",
      })
    )

    // User utters backchannel "嗯" -> playback pauses softly, then resumes without cancelling r1!
    h.emitServer(event({ type: "speech-started" }))
    expect(paused).toBe(true)
    expect(h.transport.eventsOfType("response-cancel")).toHaveLength(0)

    h.emitServer(event({ type: "input-transcription-completed", itemId: "u1", transcript: "嗯" }))
    expect(paused).toBe(false)
    expect(resumed).toBe(1)
    expect(h.transport.eventsOfType("response-cancel")).toHaveLength(0)
    expect(h.controller.getSnapshot().metrics?.falseInterruptionCount).toBe(1)
    expect(h.controller.getSnapshot().assistantDraft).toBe("Working on it")
  })

  it("ignores VAD barge-in when interruptionMode is off and supports interrupted reply recovery (PG3)", async () => {
    const h = harness({ interruptionMode: "off" })
    await h.controller.start()
    await h.open()

    h.emitServer(event({ type: "response-created", responseId: "r1" }))
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "AAAA" }))
    h.emitServer(
      event({
        type: "audio-transcript-delta",
        responseId: "r1",
        itemId: "a1",
        delta: "Step one is",
      })
    )

    h.emitServer(event({ type: "speech-started" }))
    expect(h.transport.eventsOfType("response-cancel")).toHaveLength(0)
    expect(h.controller.getSnapshot().assistantDraft).toBe("Step one is")

    // Switch back to immediate, interrupt, and recover the cut-off reply
    h.controller.setInterruptionMode("immediate")
    h.emitServer(event({ type: "speech-started" }))
    expect(h.controller.getSnapshot().interruptedAssistantDraft).toBe("Step one is")

    expect(h.controller.resumeInterruptedReply()).toBe(true)
    expect(h.controller.getSnapshot().interruptedAssistantDraft).toBeUndefined()
    const created = h.transport.eventsOfType("conversation-item-create")
    expect(JSON.stringify(created.at(-1))).toContain("Step one is")
  })

  it("accumulates usage and records both transport and audible first-audio latency (PG4)", async () => {
    let clock = 1_000
    let onAudibleStart: (() => void) | undefined
    const onUsage = jest.fn()
    const h = harness({
      now: () => clock,
      onUsage,
      createPlayback: (opts) => {
        const pb = new FakePlayback()
        pb.onEnded = opts.onEnded
        onAudibleStart = opts.onAudibleStart
        return pb as unknown as ReturnType<
          NonNullable<LiveVoiceControllerOptions["createPlayback"]>
        >
      },
    })
    await h.controller.start()
    clock = 1_120
    await h.open()
    expect(h.controller.getSnapshot().metrics?.connectDurationMs).toBe(120)

    clock = 2_000
    h.emitServer(event({ type: "speech-stopped" }))
    clock = 2_180
    h.emitServer(event({ type: "audio-delta", responseId: "r1", itemId: "a1", delta: "AAAA" }))
    clock = 2_250
    onAudibleStart?.()

    expect(h.controller.getSnapshot().metrics?.lastFirstAudioMs).toBe(180)
    expect(h.controller.getSnapshot().metrics?.lastAudibleFirstAudioMs).toBe(250)
    // Emit voice.first-audio once for delta arrival and voice.first-audible-audio once for audible start.
    const firstAudioCalls = trackEventMock.mock.calls.filter(
      ([name]) => name === "voice.first-audio"
    )
    const audibleCalls = trackEventMock.mock.calls.filter(
      ([name]) => name === "voice.first-audible-audio"
    )
    expect(firstAudioCalls).toHaveLength(1)
    expect(audibleCalls).toEqual([
      [
        "voice.first-audible-audio",
        { provider: "openai", eouToAudioMs: 180, eouToAudibleAudioMs: 250 },
      ],
    ])

    h.emitServer(
      event({
        type: "response-done",
        responseId: "r1",
        status: "completed",
        usage: { inputTokens: 100, outputTokens: 40 },
      })
    )
    h.emitServer(
      event({
        type: "session-usage",
        usage: { seconds: 42 },
      })
    )
    expect(h.controller.getSnapshot().usage).toMatchObject({
      inputTokens: 100,
      outputTokens: 40,
      seconds: 42,
      hasData: true,
    })
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        operationKey: "resp:r1",
        mode: "increment",
      })
    )
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        operationKey: "session:1",
        mode: "snapshot",
      })
    )
  })

  it("clamps push-to-talk and suppresses mid-call session-update on providers without support (PG3)", async () => {
    const h = harness({
      session: session({
        provider: "doubao",
        capabilities: {
          ...CAPABILITIES,
          supportsPushToTalk: false,
          supportsMidCallSessionUpdate: false,
          supportsNonInterruptingVad: false,
        },
      }),
      turnMode: "push-to-talk",
    })
    await h.controller.start()
    await h.open()

    expect(h.controller.getSnapshot().turnMode).toBe("vad")
    const initialUpdates = h.transport.eventsOfType("session-update").length
    h.controller.setTurnMode("push-to-talk")
    h.controller.setInterruptionMode("confirm")
    expect(h.controller.getSnapshot().turnMode).toBe("vad")
    expect(h.transport.eventsOfType("session-update")).toHaveLength(initialUpdates)
  })

  it("sends session-update with interruptResponse: false when switching to confirm on OpenAI (PG3)", async () => {
    const h = harness({
      session: session({
        capabilities: {
          ...CAPABILITIES,
          supportsMidCallSessionUpdate: true,
          supportsNonInterruptingVad: true,
        },
      }),
    })
    await h.controller.start()
    await h.open()

    const before = h.transport.eventsOfType("session-update").length
    h.controller.setInterruptionMode("confirm")
    const updates = h.transport.eventsOfType("session-update")
    expect(updates).toHaveLength(before + 1)
    expect(updates.at(-1)).toMatchObject({
      type: "session-update",
      config: { providerOptions: { interruptResponse: false } },
    })
  })

  it("pauses on app backgrounding, recovers on resume, and rebinds on Bluetooth route loss (PG5)", async () => {
    const lifecycleHolder: {
      callbacks:
        Parameters<NonNullable<LiveVoiceControllerOptions["createLifecycleMonitor"]>>[0] | null
    } = { callbacks: null }
    const disposeMonitor = jest.fn()
    const h = harness({
      deviceId: "bt-1",
      createLifecycleMonitor: (opts) => {
        lifecycleHolder.callbacks = opts
        return { start: jest.fn(), dispose: disposeMonitor }
      },
    })
    await h.controller.start()
    await h.open()
    const cap = h.getCapture()!

    // App moves to background -> capture muted and lifecycle marks backgrounded
    lifecycleHolder.callbacks?.onBackgrounded()
    expect(cap.isMuted).toBe(true)
    expect(h.controller.getSnapshot().audioLifecycle?.phase).toBe("backgrounded")
    cap.emit([0.4], 0.4)
    expect(h.transport.eventsOfType("input-audio-append")).toHaveLength(0)

    // Explicit resume restores capture and lifecycle state
    h.controller.resumeFromLifecycle()
    expect(cap.isMuted).toBe(false)
    expect(h.controller.getSnapshot().audioLifecycle?.phase).toBe("active")

    // Active Bluetooth device disappears -> rebinds to system default (undefined)
    lifecycleHolder.callbacks?.onRouteChanged({
      activeDeviceLost: true,
      routeLabel: "Built-in Mic",
      deviceIds: ["default"],
    })
    await Promise.resolve()
    expect(h.controller.getSnapshot().audioLifecycle?.phase).toBe("route-changed")
    expect(cap.device).toBeUndefined()

    await h.controller.stop()
    expect(disposeMonitor).toHaveBeenCalledTimes(1)
  })
})

describe("what the app says and hears by itself (ADR-0290)", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  const QUIET = 1_500

  async function calling(overrides: Partial<LiveVoiceControllerOptions> = {}) {
    const onHeard = jest.fn()
    const h = harness({ onHeard, ...overrides })
    await h.controller.start()
    await h.open()
    // A microphone that sends nothing at all ends the call.
    h.getCapture()!.emit([0.1], 0.1)
    const reply = (responseId: string) => {
      h.emitServer({ type: "response-created", responseId })
      h.emitServer({ type: "audio-delta", responseId, itemId: `${responseId}-i`, delta: "AAAA" })
    }
    return {
      ...h,
      onHeard,
      asked: () => h.transport.eventsOfType("response-create").length,
      told: () =>
        h.transport.sent.flatMap((sent) =>
          sent.type === "conversation-item-create" && sent.item.type === "text-message"
            ? [sent.item.text]
            : []
        ),
      reply,
      /** The provider ends a reply, and the speaker plays it to its end. */
      finish(responseId: string) {
        h.emitServer({ type: "response-done", responseId, status: "completed" })
        h.playback.drain()
      },
      say(text: string, itemId = "u1") {
        h.emitServer({ type: "speech-started", itemId })
        h.emitServer({ type: "speech-stopped", itemId })
        h.emitServer({ type: "input-transcription-completed", itemId, transcript: text })
      },
    }
  }

  it("says something of its own only once nobody speaks", async () => {
    const h = await calling()
    h.reply("r1")
    const end = h.controller.announce("a", "Task 1 is finished")
    jest.advanceTimersByTime(QUIET)
    expect(h.told()).toEqual([])

    h.finish("r1")
    jest.advanceTimersByTime(QUIET)
    expect(h.told()).toEqual(["Task 1 is finished"])
    expect(h.asked()).toBe(1)
    // It is no words of the person.
    expect(h.controller.getSnapshot().turns.filter((turn) => turn.role === "user")).toEqual([])

    h.reply("r2")
    h.finish("r2")
    await expect(end).resolves.toMatchObject({ end: "told" })
  })

  it("does not begin while the person speaks, and keeps the order", async () => {
    const h = await calling()
    h.emitServer({ type: "speech-started", itemId: "u1" })
    void h.controller.announce("a", "first")
    void h.controller.announce("b", "second")
    jest.advanceTimersByTime(QUIET)
    expect(h.told()).toEqual([])

    h.emitServer({ type: "speech-stopped", itemId: "u1" })
    h.reply("r1")
    h.finish("r1")
    jest.advanceTimersByTime(QUIET)
    expect(h.told()).toEqual(["first"])
    h.reply("r2")
    h.finish("r2")
    jest.advanceTimersByTime(QUIET)
    expect(h.told()).toEqual(["first", "second"])
  })

  it("says that an announcement was cut off, and does not repeat it", async () => {
    const h = await calling()
    const end = h.controller.announce("a", "Task 1 is finished")
    jest.advanceTimersByTime(QUIET)
    h.reply("r1")
    h.emitServer({ type: "speech-started", itemId: "u1" })

    await expect(end).resolves.toMatchObject({ end: "interrupted" })
    h.emitServer({ type: "speech-stopped", itemId: "u1" })
    h.reply("r2")
    h.finish("r2")
    jest.advanceTimersByTime(QUIET * 4)
    expect(h.told()).toHaveLength(1)
  })

  it("takes back what has not begun, and ends the rest with the call", async () => {
    const h = await calling()
    const first = h.controller.announce("a", "one")
    const second = h.controller.announce("b", "two")
    h.controller.withdrawAnnouncement("a")
    await expect(first).resolves.toMatchObject({ end: "unsaid" })

    await h.controller.stop()
    await expect(second).resolves.toMatchObject({ end: "unsaid" })
    expect(h.told()).toEqual([])
  })

  it("does not pretend where the provider takes no text or the text may not go out", async () => {
    const h = await calling({
      session: session({ capabilities: { ...CAPABILITIES, supportsTextInput: false } }),
    })
    await expect(h.controller.announce("a", "hello")).resolves.toEqual({
      end: "unavailable",
      said: "",
    })
  })

  it("skips the reply to an utterance the app takes care of, and still says the rest", async () => {
    const h = await calling()
    h.reply("r1")
    void h.controller.announce("a", "Task 1 is finished")
    h.controller.skipReply()
    expect(h.playback.active).toBe(false)
    jest.advanceTimersByTime(QUIET)
    expect(h.told()).toEqual(["Task 1 is finished"])
  })

  it("tells which announcement an utterance answers", async () => {
    const h = await calling()
    void h.controller.announce("ask", "May task 1 run the tests?")
    jest.advanceTimersByTime(QUIET)
    h.reply("r1")
    h.finish("r1")
    jest.advanceTimersByTime(QUIET)

    h.say("可以")
    expect(h.onHeard).toHaveBeenLastCalledWith({
      text: "可以",
      command: "yes",
      answers: "ask",
      overVoice: false,
    })

    // The model spoke again, so a yes is about that.
    h.reply("r2")
    h.finish("r2")
    jest.advanceTimersByTime(QUIET)
    h.say("可以", "u2")
    expect(h.onHeard).toHaveBeenLastCalledWith({ text: "可以", command: "yes", overVoice: false })
  })

  it("marks words that began over the voice, which may be its own", async () => {
    const h = await calling()
    h.reply("r1")
    h.say("可以")
    expect(h.onHeard).toHaveBeenLastCalledWith(expect.objectContaining({ overVoice: true }))

    // Right after the voice ended, the microphone may still pick it up.
    h.reply("r2")
    h.finish("r2")
    h.say("可以", "u2")
    expect(h.onHeard).toHaveBeenLastCalledWith(expect.objectContaining({ overVoice: true }))
  })

  it("ends the voice at a lone stop, without waiting for the model", async () => {
    const h = await calling()
    h.reply("r1")
    // The setting that keeps the voice going does not keep it from stopping.
    h.controller.setInterruptionMode("off")
    h.say("停")

    expect(h.playback.active).toBe(false)
    expect(h.transport.eventsOfType("response-cancel")).toHaveLength(1)
    expect(h.onHeard).toHaveBeenCalledWith(expect.objectContaining({ command: "stop" }))
    expect(h.controller.getSnapshot().phase).toBe("listening")
  })

  it("keeps what waits to be said over a stop, and says it a while later", async () => {
    const h = await calling()
    h.reply("r1")
    void h.controller.announce("a", "Task 1 is finished")
    h.controller.silence()
    h.emitServer({ type: "response-done", responseId: "r1", status: "cancelled" })
    jest.advanceTimersByTime(8_000)
    expect(h.told()).toEqual([])
    jest.advanceTimersByTime(4_000)
    expect(h.told()).toEqual(["Task 1 is finished"])
  })

  it("drops the reply the provider begins to that stop, and hears the next one", async () => {
    const h = await calling()
    h.say("停下")
    h.reply("r1")
    expect(h.playback.active).toBe(false)
    expect(h.transport.eventsOfType("response-cancel")).toHaveLength(1)
    h.emitServer({ type: "response-done", responseId: "r1", status: "cancelled" })

    h.say("今天天气怎么样", "u2")
    h.reply("r2")
    expect(h.playback.active).toBe(true)
  })

  describe("with a provider that tells little of a turn", () => {
    const gemini = () =>
      calling({
        session: session({
          provider: "google",
          capabilities: { ...CAPABILITIES, repliesOnRequest: false },
        }),
      })
    type Call = Awaited<ReturnType<typeof gemini>>
    /** Its words come as far as they are known, whole each time. */
    const words = (h: Call, transcript: string, itemId = "u1", finished?: boolean) =>
      h.emitServer({
        type: "input-transcription-completed",
        itemId,
        transcript,
        raw: { serverContent: { inputTranscription: { text: transcript, finished } } },
      })
    const audio = (h: Call, responseId: string) =>
      h.emitServer({ type: "audio-delta", responseId, itemId: `${responseId}-i`, delta: "AAAA" })

    it("ends the voice at a lone stop, and hears the next reply", async () => {
      const h = await gemini()
      words(h, "停")
      audio(h, "g1")
      jest.advanceTimersByTime(1_000)
      expect(h.playback.active).toBe(false)

      words(h, "继续说", "u2")
      audio(h, "g2")
      expect(h.playback.active).toBe(true)
    })

    it.each([
      ["好像不太对", ["好", "好像", "好像不太对"]],
      ["停掉第二个", ["停", "停掉第二个"]],
    ])("takes no command from the first bit of %s", async (text, bits) => {
      const h = await gemini()
      for (const bit of bits) {
        words(h, bit)
        jest.advanceTimersByTime(400)
      }
      expect(h.onHeard).not.toHaveBeenCalled()
      jest.advanceTimersByTime(1_000)
      expect(h.onHeard).toHaveBeenCalledTimes(1)
      expect(h.onHeard).toHaveBeenCalledWith({ text, overVoice: false })
    })

    it("puts an utterance together that an interruption split in two", async () => {
      const h = await gemini()
      words(h, "停", "u1")
      h.emitServer({ type: "speech-started" })
      words(h, "掉第二个", "u2")
      jest.advanceTimersByTime(1_000)
      expect(h.onHeard).toHaveBeenCalledTimes(1)
      expect(h.onHeard).toHaveBeenCalledWith(expect.objectContaining({ text: "停掉第二个" }))
    })

    it("does not wait where it says that these are all the words", async () => {
      const h = await gemini()
      words(h, "停下", "u1", false)
      words(h, "停下", "u1", true)
      expect(h.onHeard).toHaveBeenCalledWith(expect.objectContaining({ command: "stop" }))
    })

    it("forgets the words of a call that ended", async () => {
      const h = await gemini()
      words(h, "停")
      await h.controller.stop()
      jest.advanceTimersByTime(1_000)
      expect(h.onHeard).not.toHaveBeenCalled()
    })

    it("does not take a noise for somebody who speaks for the rest of the call", async () => {
      const h = await gemini()
      audio(h, "g1")
      h.emitServer({ type: "speech-started" })
      h.emitServer({ type: "response-done", responseId: "g1", status: "completed" })
      expect(h.controller.getSnapshot().phase).toBe("speaking")
      void h.controller.announce("a", "Task 1 is finished")

      jest.advanceTimersByTime(12_000)
      expect(h.told()).toEqual(["Task 1 is finished"])
    })

    it("does not swallow the next reply when stop is pressed and nobody said a thing", async () => {
      const h = await gemini()
      audio(h, "g1")
      h.emitServer({ type: "response-done", responseId: "g1", status: "completed" })
      h.playback.drain()
      h.controller.silence()
      // The words of an utterance may come after the reply to it.
      audio(h, "g2")
      expect(h.playback.active).toBe(true)
    })
  })

  it("does not count an announcement nobody could hear as told", async () => {
    const h = await calling()
    const silent = h.controller.announce("a", "Task 1 is finished")
    jest.advanceTimersByTime(QUIET)
    h.emitServer({ type: "response-created", responseId: "r1" })
    h.emitServer({ type: "response-done", responseId: "r1", status: "completed" })
    await expect(silent).resolves.toEqual({ end: "unsaid", said: "" })

    // The provider never answers this one.
    const lost = h.controller.announce("b", "Task 2 is finished")
    jest.advanceTimersByTime(QUIET + 10_000)
    await expect(lost).resolves.toEqual({ end: "unsaid", said: "" })
    void h.controller.announce("c", "Task 3 is finished")
    jest.advanceTimersByTime(QUIET)
    expect(h.told()).toHaveLength(3)
  })

  it("tells which words the voice found for an announcement", async () => {
    const h = await calling()
    const end = h.controller.announce("a", "It wants to run npm test")
    jest.advanceTimersByTime(QUIET)
    h.reply("r1")
    for (const delta of ["It wants to ", "run npm test"]) {
      h.emitServer({ type: "audio-transcript-delta", responseId: "r1", itemId: "r1-i", delta })
    }
    h.finish("r1")
    await expect(end).resolves.toEqual({ end: "told", said: "It wants to run npm test" })
  })

  it("does not begin an announcement over somebody who has just begun to speak", async () => {
    const h = await calling()
    const end = h.controller.announce("a", "Task 1 is finished")
    jest.advanceTimersByTime(QUIET)
    h.emitServer({ type: "speech-started", itemId: "u1" })
    h.reply("r1")
    expect(h.playback.active).toBe(false)
    await expect(end).resolves.toMatchObject({ end: "unsaid" })
    h.emitServer({ type: "response-done", responseId: "r1", status: "cancelled" })

    // Still their turn: the next announcement waits for the reply to it.
    void h.controller.announce("b", "Task 2 is finished")
    jest.advanceTimersByTime(QUIET)
    expect(h.told()).toHaveLength(1)
    h.emitServer({ type: "speech-stopped", itemId: "u1" })
    h.reply("r2")
    expect(h.playback.active).toBe(true)
  })

  it("leaves a sentence with the word stop in it to the model", async () => {
    const h = await calling()
    h.say("停掉第二个")
    h.reply("r1")
    expect(h.playback.active).toBe(true)
    expect(h.onHeard).toHaveBeenCalledWith({ text: "停掉第二个", overVoice: false })
  })
})

describe("with a model for a continuous conversation", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  const CONTINUOUS: LiveVoiceCapabilities = {
    ...CAPABILITIES,
    supportsTools: false,
    handsOver: true,
    continuous: true,
    contextSeedTokens: 5_000,
    supportsPushToTalk: false,
    supportsMidCallSessionUpdate: false,
    supportsNonInterruptingVad: false,
    repliesOnRequest: false,
  }
  const continuous = (over: Partial<PreparedEphemeralRealtimeSession> = {}) =>
    session({ modelOrResource: "gpt-live-1.2", capabilities: CONTINUOUS, ...over })

  const SOUND = encodeUplinkAudio(new Float32Array(2_400).fill(0.2))
  const TOOLS = [{ type: "function" as const, name: "start_task", parameters: {} }]

  async function calling(overrides: Partial<LiveVoiceControllerOptions> = {}) {
    const onHeard = jest.fn()
    const execute = jest.fn(async (_request: { name: string; args: unknown }) => ({
      result: "Task 1 runs",
      effect: { done: true, what: "started" as const, task: 1 },
    }))
    const decideHandOver = jest.fn<
      Promise<HandOverDecision>,
      [Parameters<NonNullable<LiveVoiceControllerOptions["decideHandOver"]>>[0]]
    >()
    const h = harness({
      session: continuous(),
      sessionConfig: { tools: TOOLS },
      onHeard,
      decideHandOver,
      toolExecution: {
        sessionId: "chat-1",
        policy: { toolRules: { start_task: "allow" } },
        execute,
      },
      ...overrides,
    })
    const connect = async () => {
      h.hooks.onOpen?.()
      h.emitServer({ type: "session-started" })
      await jest.advanceTimersByTimeAsync(0)
      h.getCapture()?.emit([0.1], 0.1)
    }
    await h.controller.start()
    await connect()
    let at = 0
    const words = (speaker: "user" | "assistant", delta: string) => {
      h.emitServer({ type: "transcript-fragment", speaker, delta, startMs: at, endMs: at + 300 })
      at += 300
    }
    return {
      ...h,
      onHeard,
      execute,
      decideHandOver,
      connect,
      pass: (ms: number) => jest.advanceTimersByTimeAsync(ms),
      voice(text: string) {
        h.emitServer({ type: "audio-chunk", delta: SOUND })
        words("assistant", text)
      },
      person: (text: string) => words("user", text),
      /** What was said to the model, and how. */
      told: () =>
        h.transport.sent.flatMap((sent) =>
          sent.type === "context-append"
            ? [
                {
                  how: (sent.providerOptions?.openai as { channel: string }).channel,
                  text: sent.content,
                  to: sent.delegationId,
                },
              ]
            : []
        ),
      turns: () => h.controller.getSnapshot().turns.map(({ role, text }) => `${role}: ${text}`),
    }
  }

  it("tells it everything at the start, and listens once that is acknowledged", async () => {
    const h = harness({
      session: continuous(),
      sessionConfig: { instructions: "Be brief." },
      contextTranscript: "Earlier: hello",
    })
    await h.controller.start()
    h.hooks.onOpen?.()
    await jest.advanceTimersByTimeAsync(0)

    expect(h.transport.sent).toEqual([
      liveStartEvent({ instructions: "Be brief." }, ["Earlier: hello"]),
    ])
    expect(h.getCapture()).toBeNull()

    h.emitServer({ type: "session-started" })
    await jest.advanceTimersByTimeAsync(0)
    expect(h.getCapture()?.started).toBe(true)
    expect(h.controller.getSnapshot().phase).toBe("listening")
  })

  it("shortens the history to what it takes, and says so", async () => {
    const h = harness({
      session: continuous({ capabilities: { ...CONTINUOUS, contextSeedTokens: 10 } }),
      contextTranscript: `${"old line\n".repeat(50)}the last line`,
    })
    await h.controller.start()
    h.hooks.onOpen?.()
    await jest.advanceTimersByTimeAsync(0)

    const sent = JSON.stringify(h.transport.sent[0])
    expect(sent).toContain("the last line")
    expect(sent.match(/old line/g)?.length ?? 0).toBeLessThan(10)
    expect(h.controller.getSnapshot().contextTruncated).toBe(true)
  })

  it("makes turns of what both sides say", async () => {
    const h = await calling()
    h.person("fix the login")
    expect(h.controller.getSnapshot().userDraft).toBe("fix the login")
    await h.pass(900)
    h.voice("Sure.")
    await h.pass(1_300)
    h.playback.drain()
    await h.pass(900)

    expect(h.turns()).toEqual(["user: fix the login", "assistant: Sure."])
    expect(h.playback.queued).toEqual([SOUND])
    expect(h.controller.getSnapshot().phase).toBe("listening")
    expect(h.onHeard).toHaveBeenCalledWith(
      expect.objectContaining({ text: "fix the login", overVoice: false })
    )
    // It has no turns to ask for, end or cut.
    const types = new Set(h.transport.sent.map(({ type }) => type))
    expect([...types].sort()).toEqual(["input-audio-append", "session-start"])
  })

  it("keeps sending sound while the microphone is shut", async () => {
    const h = await calling()
    h.controller.setMuted(true)
    const sent = () => h.transport.eventsOfType("input-audio-append")
    const before = sent().length
    await h.pass(1_000)

    const silence = sent().slice(before)
    expect(silence.length).toBeGreaterThan(2)
    const seconds = silence.reduce(
      (sum, sent) =>
        sum + decodeDownlinkAudio((sent as unknown as { audio: string }).audio).length / 24_000,
      0
    )
    expect(seconds).toBeGreaterThan(0.75)
    expect(seconds).toBeLessThan(1.05)

    await h.controller.stop()
    const after = sent().length
    await h.pass(1_000)
    expect(sent()).toHaveLength(after)
  })

  it("passes typed words on, and says what the app has to say", async () => {
    const h = await calling()
    expect(h.controller.sendTextMessage('use "main"')).toBe(true)
    expect(h.told()).toEqual([
      {
        how: "thinking",
        text: String.raw`The user typed "use \"main\"". Reply aloud now.`,
        to: null,
      },
    ])
    h.voice("All right.")
    await h.pass(1_300)
    h.playback.drain()

    const end = h.controller.announce("a", "Task 1 is finished")
    await h.pass(1_600)
    expect(h.told().at(-1)).toEqual({ how: "instructions", text: "Task 1 is finished", to: null })
    h.voice("Task one is finished.")
    await h.pass(1_300)
    h.playback.drain()
    await expect(end).resolves.toMatchObject({ end: "told", said: "Task one is finished." })
  })

  it("does not take an answer to the person for its announcement", async () => {
    const h = await calling()
    const end = h.controller.announce("a", "Task 1 is finished")
    await h.pass(1_600)
    h.person("wait")

    await expect(end).resolves.toMatchObject({ end: "unsaid" })
  })

  it("is told to be quiet, and stays so until somebody speaks", async () => {
    const h = await calling()
    h.voice("First I will")
    h.controller.silence()
    await h.pass(400)
    expect(h.playback.interrupts).toBeGreaterThan(0)
    expect(h.transport.eventsOfType("response-cancel")).toHaveLength(1)

    const heard = h.playback.queued.length
    h.voice(" and then")
    await h.pass(400)
    h.voice(" and also")
    expect(h.playback.queued).toHaveLength(heard)

    await h.pass(1_000)
    h.person("go on")
    h.voice("Very well.")
    expect(h.playback.queued.length).toBeGreaterThan(heard)
  })

  describe("handing over", () => {
    it("has it worked out, does it, and tells the model what came of it", async () => {
      const h = await calling()
      h.decideHandOver
        .mockResolvedValueOnce({
          calls: [{ tool: "start_task", arguments: { title: "Login" } }],
        })
        .mockResolvedValueOnce({ say: "Task one has started." })
      h.person("fix the login")
      h.emitServer({ type: "delegation-created", delegationId: "item_1", offsetMs: 300 })
      await h.pass(1_000)

      expect(h.execute).toHaveBeenCalledWith(
        expect.objectContaining({ name: "start_task", args: { title: "Login" } })
      )
      expect(h.decideHandOver.mock.calls[0][0].conversation).toContain("User: fix the login")
      expect(h.decideHandOver.mock.calls[1][0].done[0].output).toContain("Task 1 runs")
      expect(h.told()).toEqual([{ how: "commentary", text: "Task one has started.", to: "item_1" }])
      expect(h.controller.getToolRecords()).toEqual([
        expect.objectContaining({ name: "start_task", status: "completed" }),
      ])
      // The result goes to the small model. This one cannot take it.
      expect(h.transport.eventsOfType("conversation-item-create")).toEqual([])
    })

    it("lets it be known, and not said, after a stop", async () => {
      const h = await calling()
      h.decideHandOver.mockResolvedValueOnce({ say: "Two tasks run." })
      h.person("how is it going")
      h.emitServer({ type: "delegation-created", delegationId: "item_1", offsetMs: 300 })
      h.controller.silence()
      await h.pass(1_000)

      expect(h.told().at(-1)).toEqual({ how: "thinking", text: "Two tasks run.", to: "item_1" })
    })

    it("does not act on what the app took care of itself", async () => {
      const h = await calling()
      h.person("stop")
      await h.pass(1_700)
      h.emitServer({ type: "delegation-created", delegationId: "item_1", offsetMs: 300 })
      await h.pass(3_000)

      expect(h.onHeard).toHaveBeenCalledWith(expect.objectContaining({ command: "stop" }))
      expect(h.decideHandOver).not.toHaveBeenCalled()
    })

    it("says so when nothing can be handed over", async () => {
      const h = await calling({ toolExecution: undefined })
      h.emitServer({ type: "delegation-created", delegationId: "item_1", offsetMs: 300 })

      expect(h.told()).toEqual([
        expect.objectContaining({
          how: "commentary",
          to: "item_1",
          text: expect.stringMatching(/only talk/),
        }),
      ])
    })
  })

  it("stays in the call when a command was refused", async () => {
    const h = await calling()
    h.emitServer({ type: "error", message: "content is too long", code: "invalid_request" })

    expect(h.errors).toEqual([])
    expect(h.controller.getSnapshot().phase).toBe("listening")
  })

  it("ends for good when the content rules ended it", async () => {
    const reconnectSession = jest.fn()
    const h = await calling({ reconnectSession })
    h.emitServer({ type: "session-closed", reason: "content", usage: { seconds: 5 } })
    await h.pass(5_000)

    expect(h.errors).toHaveLength(1)
    expect(h.controller.getSnapshot().phase).toBe("error")
    expect(reconnectSession).not.toHaveBeenCalled()
  })

  it("goes on in a new session, told what was said, and adds up what both cost", async () => {
    const onUsage = jest.fn()
    const h = await calling({
      onUsage,
      sleep: async () => undefined,
      reconnectSession: jest.fn(async () => ({
        session: continuous(),
        adapter: adapter(),
        sessionConfig: { tools: TOOLS },
      })),
    })
    h.voice("Task one runs.")
    await h.pass(400)
    h.person("and the")
    h.emitServer({ type: "session-usage", usage: { seconds: 60 } })
    h.emitServer({ type: "session-closed", reason: "expired", usage: { seconds: 90 } })
    h.transport.closed = null
    await h.pass(100)
    await h.connect()

    const starts = h.transport.eventsOfType("session-start")
    expect(starts).toHaveLength(2)
    expect(JSON.stringify(starts[1])).toContain("Task one runs.")
    expect(JSON.stringify(starts[1])).toContain("and the")

    h.emitServer({ type: "session-usage", usage: { seconds: 30 } })
    expect(h.controller.getSnapshot().usage?.seconds).toBe(120)
    expect(onUsage).toHaveBeenCalledWith({
      operationKey: "session:1",
      usage: { seconds: 90 },
      mode: "snapshot",
    })
    expect(onUsage).toHaveBeenLastCalledWith({
      operationKey: "session:2",
      usage: { seconds: 30 },
      mode: "snapshot",
    })
  })

  describe("hanging up", () => {
    it("waits a moment for what the call cost", async () => {
      const onUsage = jest.fn()
      const h = await calling({ onUsage })
      await h.controller.stop()
      expect(h.transport.sent.at(-1)).toEqual({ type: "session-close" })
      expect(h.transport.closed).toBeNull()
      expect(h.controller.getSnapshot().phase).toBe("idle")

      h.emitServer({ type: "session-closed", reason: "close_requested", usage: { seconds: 42 } })
      expect(onUsage).toHaveBeenCalledWith({
        operationKey: "session:1",
        usage: { seconds: 42 },
        mode: "snapshot",
      })
      expect(h.transport.closed).toMatchObject({ code: 1000 })
    })

    it("does not wait for ever", async () => {
      const h = await calling()
      await h.controller.stop()
      await h.pass(5_000)

      expect(h.transport.closed).toMatchObject({ code: 1000 })
    })

    it("keeps what was said last", async () => {
      const h = await calling()
      h.voice("Goodbye.")
      await h.pass(400)
      h.person("bye")
      h.controller.settleTurns()

      expect(h.turns()).toEqual(["assistant: Goodbye.", "user: bye"])
    })

    it("keeps an answer that came right behind the question behind it", async () => {
      const h = await calling()
      h.person("bye")
      await h.pass(100)
      h.voice("Goodbye.")
      await h.pass(400)
      h.controller.settleTurns()

      expect(h.turns()).toEqual(["user: bye", "assistant: Goodbye."])
    })
  })
})
