import type {
  SpeechDictationRequest,
  SpeechDictationSession,
  SpeechMicrophone,
} from "@/types/modules/ports/speech"

import { createPetCardDictations, dictationFailureCode } from "./dictation-host"

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function setup(options: { fail?: unknown } = {}) {
  const engines: {
    request: SpeechDictationRequest
    microphone: SpeechMicrophone
    frames: { samples: Float32Array; rms: number }[]
    session: jest.Mocked<SpeechDictationSession>
    recording: boolean
  }[] = []
  const emit = jest.fn()
  const dictations = createPetCardDictations({
    engine: () => ({ source: "local", language: "en-US" }),
    async startEngine(request) {
      if (options.fail) throw options.fail
      const frames: { samples: Float32Array; rms: number }[] = []
      const microphone = request.openMicrophone!({
        sampleRate: 16_000,
        frameSamples: 320,
        deviceId: "mic",
        onFrame: (frame) => frames.push(frame),
        onError: jest.fn(),
        onTrackEnded: jest.fn(),
      })
      const engine = {
        request,
        microphone,
        frames,
        session: { stop: jest.fn(async () => "hello"), abort: jest.fn() },
        recording: false,
      }
      engines.push(engine)
      await microphone.start()
      engine.recording = true
      return engine.session
    },
    emit,
  })
  return { dictations, engines, emit }
}

describe("createPetCardDictations", () => {
  it("asks the card to record, and starts the engine on its first audio", async () => {
    const { dictations, engines, emit } = setup()
    dictations.start("d1")
    expect(dictations.audio("d1", 16_000, new Float32Array(10))).toBe(false)
    await flush()
    expect(emit).toHaveBeenCalledWith("d1", {
      kind: "record",
      sampleRate: 16_000,
      frameSamples: 320,
      deviceId: "mic",
    })
    expect(engines[0]!.recording).toBe(false)
    // Twice the engine's rate: 20 ms is 640 samples there.
    expect(dictations.audio("d1", 32_000, new Float32Array(1_600).fill(0.5))).toBe(true)
    await flush()
    expect(engines[0]!.recording).toBe(true)
    expect(engines[0]!.microphone.sampleRate).toBe(32_000)
    expect(engines[0]!.frames.map((frame) => frame.samples.length)).toEqual([640, 640, 320])
    expect(engines[0]!.frames[0]!.rms).toBeCloseTo(0.5)

    engines[0]!.request.onInterim("hel")
    expect(emit).toHaveBeenLastCalledWith("d1", { kind: "interim", text: "hel" })
    await expect(dictations.stop("d1")).resolves.toBe("hello")
    expect(dictations.audio("d1", 16_000, new Float32Array(1))).toBe(false)
    await expect(dictations.stop("d1")).rejects.toThrow()
  })

  it("ends one dictation when another starts, and says nothing more about it", async () => {
    const { dictations, engines, emit } = setup()
    dictations.start("d1")
    await flush()
    dictations.audio("d1", 16_000, new Float32Array(320))
    await flush()
    dictations.start("d2")
    await flush()
    expect(engines[0]!.request.signal.aborted).toBe(true)
    expect(engines[0]!.session.abort).toHaveBeenCalled()
    emit.mockClear()
    engines[0]!.request.onInterim("late")
    engines[0]!.request.onError(new Error("late"))
    dictations.cancel("d1")
    expect(emit).not.toHaveBeenCalled()
    expect(dictations.audio("d2", 16_000, new Float32Array(1))).toBe(true)
    dictations.cancel()
    expect(dictations.audio("d2", 16_000, new Float32Array(1))).toBe(false)
  })

  it("tells the card with the engine's code why it could not start or carry on", async () => {
    const refused = setup({
      fail: Object.assign(new Error(), { code: "dictation-consent-required" }),
    })
    refused.dictations.start("d1")
    await flush()
    expect(refused.emit).toHaveBeenCalledWith("d1", {
      kind: "error",
      code: "dictation-consent-required",
    })
    const { dictations, engines, emit } = setup()
    dictations.start("d1")
    await flush()
    engines[0]!.request.onError(Object.assign(new Error(), { code: "dictation-too-long" }))
    expect(emit).toHaveBeenLastCalledWith("d1", { kind: "error", code: "dictation-too-long" })
  })
})

describe("dictationFailureCode", () => {
  it("reads an engine's code or a formatter's reason, and nothing else", () => {
    expect(dictationFailureCode({ code: "no-speech" })).toBe("no-speech")
    expect(dictationFailureCode({ reason: "no-model" })).toBe("no-model")
    expect(dictationFailureCode({ code: "Private text!" })).toBe("generic")
    expect(dictationFailureCode(null)).toBe("generic")
  })
})
