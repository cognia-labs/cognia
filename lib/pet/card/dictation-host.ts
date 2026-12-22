// Dictation for the pet card, on the main window's side (ADR-0273 §7, plan
// P2). The card's window has the microphone and the person's gesture; this
// window has the speech settings, the provider keys and the downloaded model.
// So the card records and streams, and the same speech engine the main
// composer uses recognises here, told to take its audio from the card
// (`openMicrophone`).

import { createLogger } from "@cognia/logging"
import type {
  SpeechDictationRequest,
  SpeechDictationSession,
  SpeechMicrophone,
  SpeechMicrophoneOptions,
} from "@/types/modules/ports/speech"
import type { PetCardDictationUpdate } from "./protocol"

const log = createLogger("pet")

/** The person's engine choice, read when a dictation starts. */
export type PetCardDictationEngine = Pick<
  SpeechDictationRequest,
  "source" | "language" | "deviceId" | "providerId" | "modelId"
>

export interface PetCardDictationDeps {
  engine(): PetCardDictationEngine
  startEngine(request: SpeechDictationRequest): Promise<SpeechDictationSession>
  emit(dictationId: string, update: PetCardDictationUpdate): void
}

export interface PetCardDictations {
  /** Begin one, ending any other. What happens next goes to `emit`. */
  start(dictationId: string): void
  /** False when that dictation is over: the card stops recording. */
  audio(dictationId: string, sampleRate: number, samples: Float32Array): boolean
  stop(dictationId: string): Promise<string>
  /** End this one, or whichever runs. */
  cancel(dictationId?: string): void
}

/** The speech engine's code (or the formatter's reason) on a failure. */
export function dictationFailureCode(error: unknown): string {
  const { code, reason } = (error ?? {}) as { code?: unknown; reason?: unknown }
  for (const candidate of [code, reason]) {
    if (typeof candidate === "string" && /^[a-z][a-z-]{0,63}$/.test(candidate)) return candidate
  }
  return "generic"
}

interface CardMicrophone extends SpeechMicrophone {
  push(sampleRate: number, samples: Float32Array): void
}

/** The engine's microphone, whose frames arrive over the bridge. */
function cardMicrophone(
  options: SpeechMicrophoneOptions,
  signal: AbortSignal,
  record: () => void
): CardMicrophone {
  let rate = options.sampleRate
  let open: (() => void) | null = null
  let disposed = false
  return {
    get sampleRate() {
      return rate
    },
    // Recording once the card's first audio is here: only then did its
    // microphone really open.
    start: () =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        open = resolve
        record()
      }),
    async dispose() {
      disposed = true
    },
    push(sampleRate, samples) {
      if (disposed) return
      rate = sampleRate
      open?.()
      open = null
      // The card sends longer stretches than an engine's frame, which carries
      // its own loudness: cut them back to size.
      const size = Math.max(1, Math.round((options.frameSamples * sampleRate) / options.sampleRate))
      for (let start = 0; start < samples.length; start += size) {
        const frame = samples.subarray(start, start + size)
        let sum = 0
        for (const sample of frame) sum += sample * sample
        options.onFrame({ samples: frame, rms: Math.sqrt(sum / frame.length) })
      }
    },
  }
}

interface Running {
  id: string
  abort: AbortController
  session: Promise<SpeechDictationSession>
  microphone: CardMicrophone | null
}

export function createPetCardDictations(deps: PetCardDictationDeps): PetCardDictations {
  let running: Running | null = null

  const cancel = (dictationId?: string) => {
    const current = running
    if (!current || (dictationId !== undefined && current.id !== dictationId)) return
    running = null
    current.abort.abort(new DOMException("Dictation cancelled", "AbortError"))
    void current.session.then(
      (session) => session.abort(),
      () => {}
    )
  }

  const failed = (current: Running, error: unknown) => {
    if (running !== current || current.abort.signal.aborted) return
    const code = dictationFailureCode(error)
    log.warn("pet card dictation failed", { code })
    cancel(current.id)
    deps.emit(current.id, { kind: "error", code })
  }

  return {
    start(dictationId) {
      cancel()
      const abort = new AbortController()
      const engine = deps.engine()
      const current: Running = {
        id: dictationId,
        abort,
        microphone: null,
        session: Promise.resolve().then(() =>
          deps.startEngine({
            ...engine,
            signal: abort.signal,
            openMicrophone: (options) =>
              (current.microphone = cardMicrophone(options, abort.signal, () =>
                deps.emit(dictationId, {
                  kind: "record",
                  sampleRate: options.sampleRate,
                  frameSamples: options.frameSamples,
                  ...(options.deviceId ? { deviceId: options.deviceId } : {}),
                })
              )),
            onInterim: (text) => {
              if (running === current) deps.emit(dictationId, { kind: "interim", text })
            },
            onError: (error) => failed(current, error),
          })
        ),
      }
      running = current
      current.session.catch((error: unknown) => failed(current, error))
    },
    audio(dictationId, sampleRate, samples) {
      if (running?.id !== dictationId || !running.microphone) return false
      running.microphone.push(sampleRate, samples)
      return true
    },
    async stop(dictationId) {
      const current = running
      if (current?.id !== dictationId) throw new Error("no such dictation")
      try {
        return await (await current.session).stop()
      } finally {
        if (running === current) running = null
      }
    },
    cancel,
  }
}
