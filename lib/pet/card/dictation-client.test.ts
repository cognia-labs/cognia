import type { SpeechMicrophoneOptions } from "@/types/modules/ports/speech"

import { PetCardBridgeError } from "./bridge"
import { startPetCardDictation } from "./dictation-client"
import type { PetCardDictationUpdate } from "./protocol"

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function setup(micError?: Error) {
  const listeners = new Set<(id: string, update: PetCardDictationUpdate) => void>()
  const calls: [string, Record<string, unknown>][] = []
  let answer: (kind: string) => unknown = (kind) => (kind === "dictationStop" ? { text: "hi" } : {})
  let mic!: SpeechMicrophoneOptions
  const dispose = jest.fn(async () => {})
  const abort = new AbortController()
  const onInterim = jest.fn()
  const onError = jest.fn()
  const session = startPetCardDictation(
    {
      request: (async (kind: string, body: Record<string, unknown>) => {
        calls.push([kind, body])
        return answer(kind)
      }) as never,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      conversationId: "c1",
      newId: () => "d1",
      openMicrophone: (options) => {
        mic = options
        return {
          sampleRate: 16_000,
          start: async () => {
            if (micError) throw micError
          },
          dispose,
        }
      },
    },
    { signal: abort.signal, onInterim, onError }
  )
  session.catch(() => {})
  return {
    session,
    calls,
    listeners,
    dispose,
    abort,
    onInterim,
    onError,
    say: (update: PetCardDictationUpdate, id = "d1") =>
      listeners.forEach((listener) => listener(id, update)),
    speak: (length: number) => mic.onFrame({ samples: new Float32Array(length), rms: 0.1 }),
    kinds: () => calls.map(([kind]) => kind),
    answerWith: (next: typeof answer) => (answer = next),
  }
}
const RECORD = { kind: "record", sampleRate: 16_000, frameSamples: 320 } as const

describe("startPetCardDictation", () => {
  it("records once the engine asks, streams, and returns the main window's transcript", async () => {
    const run = setup()
    await flush()
    expect(run.kinds()).toEqual(["dictationStart"])
    run.say(RECORD, "someone-else")
    run.say(RECORD)
    const session = await run.session
    for (let frame = 0; frame < 5; frame += 1) run.speak(320)
    run.speak(320)
    run.say({ kind: "interim", text: "h" })
    expect(run.onInterim).toHaveBeenCalledWith("h")
    await expect(session.stop()).resolves.toBe("hi")
    // A tenth of a second each, the rest before the transcript is asked for.
    expect(run.kinds()).toEqual([
      "dictationStart",
      "dictationAudio",
      "dictationAudio",
      "dictationStop",
    ])
    expect((run.calls[1]![1].samples as Float32Array).length).toBe(1_600)
    expect((run.calls[2]![1].samples as Float32Array).length).toBe(320)
    expect(run.dispose).toHaveBeenCalled()
    expect(run.listeners.size).toBe(0)
  })

  it("does not start when the engine or the microphone refuses", async () => {
    const engine = setup()
    engine.say({ kind: "error", code: "dictation-provider-required" })
    await expect(engine.session).rejects.toMatchObject({ code: "dictation-provider-required" })

    const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" })
    const microphone = setup(denied)
    microphone.say(RECORD)
    await expect(microphone.session).rejects.toBe(denied)
    await flush()
    expect(microphone.kinds()).toContain("dictationCancel")
  })

  it("ends and says so when the main window stops listening mid-recording", async () => {
    const run = setup()
    run.say(RECORD)
    await run.session
    run.answerWith((kind) => {
      if (kind === "dictationAudio") throw new PetCardBridgeError("not-found")
      return {}
    })
    run.speak(1_600)
    await flush()
    expect(run.onError).toHaveBeenCalledWith(expect.objectContaining({ code: "not-found" }))
    expect(run.dispose).toHaveBeenCalled()
  })

  it("reports a failed transcript by the engine's code", async () => {
    const run = setup()
    run.say(RECORD)
    const session = await run.session
    run.answerWith(() => {
      throw new PetCardBridgeError("dictation", "dictation-provider-failed")
    })
    await expect(session.stop()).rejects.toMatchObject({ code: "dictation-provider-failed" })
  })

  it("lets go of the microphone when it is cancelled", async () => {
    const run = setup()
    run.say(RECORD)
    await run.session
    run.abort.abort()
    await flush()
    expect(run.kinds()).toContain("dictationCancel")
    expect(run.dispose).toHaveBeenCalled()

    const early = setup()
    early.abort.abort()
    await expect(early.session).rejects.toMatchObject({ name: "AbortError" })
  })
})
