// Dictation for the pet card, on the card's side (ADR-0273 §7, plan P2): this
// window records, the main window recognises. It answers the speech port's own
// `dictation.start`, so the main composer's capture button works over it
// unchanged.

import type {
  SpeechDictationRequest,
  SpeechDictationSession,
  SpeechMicrophone,
  SpeechMicrophoneOptions,
} from "@/types/modules/ports/speech"

import { PetCardBridgeError, type CardBridge } from "./bridge"
import type { PetCardDictationUpdate } from "./protocol"

/** A transcript waits for a provider's answer, which the engine bounds at 90 s. */
export const PET_CARD_TRANSCRIPT_TIMEOUT_MS = 100_000
/** How much recording one message carries. */
const SEND_EVERY_SECONDS = 0.1

export interface PetCardDictationClient {
  request: CardBridge["request"]
  subscribe(listener: (dictationId: string, update: PetCardDictationUpdate) => void): () => void
  conversationId: string
  newId(): string
  /** This window's microphone. */
  openMicrophone(options: SpeechMicrophoneOptions): SpeechMicrophone
}

/** An error as the capture button reads it: by the engine's code. */
class DictationFailure extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = "DictationFailure"
  }
}

function failureOf(error: unknown): unknown {
  if (!(error instanceof PetCardBridgeError)) return error
  return new DictationFailure(error.code === "dictation" ? (error.detail ?? "generic") : error.code)
}

export async function startPetCardDictation(
  client: PetCardDictationClient,
  request: Pick<SpeechDictationRequest, "signal" | "onInterim" | "onError">
): Promise<SpeechDictationSession> {
  const { signal } = request
  signal.throwIfAborted()
  const dictationId = client.newId()
  let microphone: SpeechMicrophone | null = null
  let queued: Float32Array[] = []
  let queuedLength = 0
  let recording = false
  let over = false

  const release = async () => {
    const open = microphone
    microphone = null
    await open?.dispose()
  }

  const end = () => {
    if (over) return
    over = true
    unsubscribe()
    signal.removeEventListener("abort", abort)
    void release()
  }

  function abort() {
    if (over) return
    end()
    void client.request("dictationCancel", { dictationId }).catch(() => {})
  }

  const fail = (error: unknown) => {
    if (over) return
    abort()
    if (recording) request.onError(failureOf(error))
    else rejectStart(failureOf(error))
  }

  const flush = async () => {
    if (queuedLength === 0 || !microphone) return
    const samples = new Float32Array(queuedLength)
    let offset = 0
    for (const part of queued) {
      samples.set(part, offset)
      offset += part.length
    }
    queued = []
    queuedLength = 0
    const { sampleRate } = microphone
    try {
      await client.request("dictationAudio", { dictationId, sampleRate, samples })
    } catch (error) {
      fail(error)
    }
  }

  let resolveStart!: () => void
  let rejectStart!: (error: unknown) => void
  const started = new Promise<void>((resolve, reject) => {
    resolveStart = resolve
    rejectStart = reject
  })
  signal.addEventListener("abort", () => rejectStart(signal.reason), { once: true })

  const record = async (update: Extract<PetCardDictationUpdate, { kind: "record" }>) => {
    if (microphone) return
    microphone = client.openMicrophone({
      sampleRate: update.sampleRate,
      frameSamples: update.frameSamples,
      ...(update.deviceId ? { deviceId: update.deviceId } : {}),
      onError: fail,
      onTrackEnded: () => fail(new DictationFailure("dictation-audio-ended")),
      onFrame: ({ samples }) => {
        if (over || !microphone) return
        queued.push(samples.slice())
        queuedLength += samples.length
        if (queuedLength >= microphone.sampleRate * SEND_EVERY_SECONDS) void flush()
      },
    })
    try {
      await microphone.start()
      if (over) return
      recording = true
      resolveStart()
    } catch (error) {
      fail(error)
    }
  }

  const unsubscribe = client.subscribe((id, update) => {
    if (id !== dictationId || over) return
    if (update.kind === "record") void record(update)
    else if (update.kind === "interim") request.onInterim(update.text)
    else fail(new DictationFailure(update.code))
  })
  signal.addEventListener("abort", abort, { once: true })

  client
    .request("dictationStart", { conversationId: client.conversationId, dictationId })
    .catch(fail)
  await started

  return {
    abort,
    async stop() {
      if (over) throw new DictationFailure("generic")
      // The last stretch goes before the microphone does, then the transcript
      // is asked for: the channel keeps that order.
      const last = flush()
      await release()
      await last
      if (over) throw new DictationFailure("generic")
      try {
        const { text } = await client.request(
          "dictationStop",
          { dictationId },
          { timeoutMs: PET_CARD_TRANSCRIPT_TIMEOUT_MS }
        )
        return text
      } catch (error) {
        throw failureOf(error)
      } finally {
        end()
      }
    },
  }
}
