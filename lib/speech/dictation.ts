import { speechLanguageForLocale } from "@cognia/tts/speech"
import { withTimeout } from "@cognia/primitives/with-timeout"
import type {
  LiveTranscriptionInput,
  TranscriptionCreateInput,
  TranscriptionCreateOutput,
} from "@/lib/ai/operations/handlers/media"
import { liveTranscriptionRate } from "@cognia/provider-types/transcription-models"
import { isTauri } from "@/lib/tauri"
import { createMicCapture } from "@/lib/voice/live/capture"
import {
  createStreamingResampler,
  encodeUplinkAudio,
  type StreamingResampler,
} from "@/lib/voice/live/pcm-codec"
import type { SpeechDictationRequest, SpeechDictationSession } from "@/types/modules/ports/speech"
import { hasDictationConsent } from "./dictation-upload"
import { speechSettingsView } from "./settings"

const SAMPLE_RATE = 16_000
const WHISPER_TASK = "automatic-speech-recognition"

type DictationErrorCode =
  | "dictation-provider-required"
  | "dictation-consent-required"
  | "dictation-provider-unsupported"
  | "dictation-provider-failed"
  | "dictation-model-failed"
  | "dictation-audio-ended"
  | "dictation-too-long"

class DictationError extends Error {
  constructor(
    readonly code: DictationErrorCode,
    cause?: unknown
  ) {
    super(code, { cause })
    this.name = "DictationError"
  }
}

type Recognize = (audio: Float32Array, signal: AbortSignal) => Promise<string>

type DictationStream = {
  push(samples: Float32Array, rms: number): void
  finish(): Promise<string>
  abort(): void
}

const WINDOW = SAMPLE_RATE * 12
const OVERLAP = SAMPLE_RATE * 2
type WhisperOutput = {
  text: string
  chunks?: { text: string; timestamp: [number, number | null] }[]
}

// Prefer a real speech boundary. Re-decode the provisional words after that
// boundary with more context and never revise the preceding segments.
function whisperBoundary({ text, chunks }: WhisperOutput) {
  if (!Array.isArray(chunks) || !chunks.every((part) => typeof part?.text === "string")) return
  if (
    chunks
      .map((part) => part.text)
      .join("")
      .trim() !== text.trim()
  )
    return
  for (let i = chunks.length - 1; i >= 0; i--) {
    const end = chunks[i].timestamp?.[1]
    if (typeof end !== "number") continue
    const samples = Math.round(end * SAMPLE_RATE)
    if (samples >= WINDOW / 2 && samples <= WINDOW - OVERLAP) {
      return {
        samples,
        text: chunks
          .slice(0, i + 1)
          .map((part) => part.text)
          .join("")
          .trim(),
      }
    }
  }
}

// Continuous speech can span the entire window with no usable timestamps.
// Only in that case replay two seconds and align a suffix of the previous
// hypothesis with the new prefix. Never deduplicate non-overlapping segments.
function appendWhisper(prefix: string, tail: string, overlap: boolean) {
  if (!prefix || !tail) return prefix || tail
  if (overlap) {
    const words = /[\p{Script=Latin}\p{N}_]+|[\p{L}\p{M}]/gu
    const left = Array.from(prefix.slice(-256).matchAll(words))
    const right = Array.from(tail.slice(0, 256).matchAll(words))
    for (let n = Math.min(left.length, right.length); n > 0; n--) {
      if (
        !left.slice(-n, -1).every(([word], i) => word.toLowerCase() === right[i][0].toLowerCase())
      )
        continue
      const last = right[n - 1]
      const previous = left[left.length - 1][0]
      if (previous.toLowerCase() !== last[0].toLowerCase()) {
        // Only complete a clipped word when an earlier matching word anchors it.
        if (
          n > 1 &&
          /^[a-z]{3,}$/i.test(previous) &&
          prefix.endsWith(previous) &&
          last[0].toLowerCase().startsWith(previous.toLowerCase())
        )
          return prefix.slice(0, -previous.length) + tail.slice(last.index)
        continue
      }
      const rest = tail.slice(last.index + last[0].length)
      return rest && /^\p{P}/u.test(rest) ? prefix.replace(/\p{P}+$/u, "") + rest : prefix + rest
    }
  }
  const space =
    /[\p{Script=Latin}\p{N}.,!?]$/u.test(prefix) && /^[\p{Script=Latin}\p{N}]/u.test(tail)
  return prefix + (space ? " " : "") + tail
}

async function prepareWhisper(
  request: SpeechDictationRequest,
  language: string,
  signal: AbortSignal,
  fail: (error: unknown) => void
): Promise<DictationStream> {
  try {
    const { getTransformersManager, getModelPresetsForTask } =
      await import("@cognia/transformers-runtime")
    signal.throwIfAborted()
    const manager = getTransformersManager()
    const preset = getModelPresetsForTask(WHISPER_TASK)[0]
    const options = { device: "wasm" as const, dtype: preset.recommendedDtype, timeoutMs: 300_000 }
    // Download before opening the microphone. Never interpret a stale vendor
    // model setting as a Hub id or attempt remote recognition on failure.
    await manager.loadModel(WHISPER_TASK, preset.modelId, { ...options, signal })
    return whisperStream(request, signal, fail, async (audio) => {
      const result = await manager.infer<WhisperOutput>(WHISPER_TASK, preset.modelId, audio, {
        ...options,
        signal,
        language,
        chunkLengthSeconds: 30,
        returnTimestamps: true,
      })
      if (typeof result.output?.text !== "string")
        throw new DictationError("dictation-model-failed")
      return result.output
    })
  } catch (error) {
    signal.throwIfAborted()
    throw new DictationError("dictation-model-failed", error)
  }
}

function whisperStream(
  request: SpeechDictationRequest,
  signal: AbortSignal,
  fail: (error: unknown) => void,
  infer: (audio: Float32Array) => Promise<WhisperOutput>
): DictationStream {
  const frames: { samples: Float32Array; voiced: boolean }[] = []
  let received = 0
  let lastVoiced = 0
  let consumed = 0
  let decoded = 0
  let prefix = ""
  let overlap = false
  let transcript = ""
  let stopping = false
  let running: Promise<void> | undefined

  function discard(count: number) {
    consumed += count
    let i = 0
    while (i < frames.length && count >= frames[i].samples.length)
      count -= frames[i++].samples.length
    frames.splice(0, i)
    if (count) frames[0].samples = frames[0].samples.subarray(count)
  }

  async function decode() {
    try {
      while (lastVoiced - decoded >= (stopping ? 1 : OVERLAP)) {
        signal.throwIfAborted()
        const audio = new Float32Array(Math.min(WINDOW, received - consumed))
        let offset = 0
        let voicedEnd = 0
        for (const frame of frames) {
          const samples = frame.samples.subarray(0, audio.length - offset)
          audio.set(samples, offset)
          offset += samples.length
          if (frame.voiced) voicedEnd = offset
          if (offset === audio.length) break
        }
        const output = voicedEnd ? await infer(audio) : { text: "" }
        signal.throwIfAborted()
        decoded = consumed + audio.length
        transcript = appendWhisper(prefix, output.text.trim(), overlap)
        if (audio.length === WINDOW) {
          const boundary = whisperBoundary(output)
          prefix = boundary ? appendWhisper(prefix, boundary.text, overlap) : transcript
          overlap = !boundary && voicedEnd > WINDOW - OVERLAP && Boolean(output.text.trim())
          discard(boundary?.samples ?? WINDOW - OVERLAP)
        }
        if (voicedEnd && !stopping) request.onInterim(transcript)
      }
    } catch (error) {
      signal.throwIfAborted()
      throw new DictationError("dictation-model-failed", error)
    }
  }

  function preview() {
    if (running || stopping || signal.aborted || lastVoiced - decoded < OVERLAP) return
    running = decode()
    void running.then(() => {
      running = undefined
      preview()
    }, fail)
  }

  return {
    push(samples, rms) {
      const voiced = rms > 0.001
      frames.push({ samples, voiced })
      received += samples.length
      if (voiced) lastVoiced = received
      preview()
    },
    async finish() {
      stopping = true
      await running
      signal.throwIfAborted()
      await decode()
      return transcript
    },
    abort() {
      frames.length = 0
    },
  }
}

async function prepareProvider(
  request: SpeechDictationRequest,
  language: string,
  signal: AbortSignal,
  fail: (error: unknown) => void,
  live: boolean
): Promise<DictationStream | Recognize> {
  const providerId = request.providerId?.trim()
  const model = request.modelId?.trim()
  if (!providerId || !model) throw new DictationError("dictation-provider-required")
  const { transcriptionSupport } =
    await import("@cognia/provider-core/operations/capability-matrix")
  if (
    (live && !isTauri()) ||
    transcriptionSupport(providerId, live ? undefined : model) === "unsupported"
  ) {
    throw new DictationError("dictation-provider-unsupported")
  }
  // Never apply a replacement grant to audio captured under an earlier one.
  const binding = speechSettingsView.get()?.dictation?.uploadBinding
  let verified: ReturnType<typeof speechSettingsView.get> = null
  const checkConsent = () => {
    const settings = speechSettingsView.get()
    const active = settings?.dictation
    if (
      !settings ||
      active?.source !== "provider" ||
      !active.allowUpload ||
      active.uploadBinding !== binding ||
      active.providerId !== providerId ||
      active.modelId !== model ||
      (verified !== settings && !hasDictationConsent(settings))
    ) {
      throw new DictationError("dictation-consent-required")
    }
    // The settings store publishes a new snapshot on each edit.
    verified = settings
  }
  checkConsent()
  const [{ getProviderOperationExecutor }, { recordSurfaceUsage, swallowUsageWrite }] =
    await Promise.all([import("@/lib/ai/operations"), import("@/lib/db/session-usage")])
  signal.throwIfAborted()
  checkConsent()
  // Revocation also covers pending native handshakes and uploads after
  // the recorder has stopped and there are no more microphone frames.
  const unsubscribe = speechSettingsView.subscribe(() => {
    try {
      checkConsent()
    } catch (error) {
      fail(error)
    }
  })
  signal.addEventListener("abort", unsubscribe, { once: true })
  const dispatch = async (input: TranscriptionCreateInput | LiveTranscriptionInput) => {
    signal.throwIfAborted()
    checkConsent()
    const result = await getProviderOperationExecutor().execute<
      typeof input,
      TranscriptionCreateOutput
    >(
      {
        operationId: "transcription.create",
        providerId,
        surface: "renderer",
        scopes: ["provider:invoke"],
        input,
      },
      { signal, requireNativeHandler: true }
    )
    signal.throwIfAborted()
    if (!result.ok) throw new DictationError("dictation-provider-failed", result.failure)
    // The usage ledger has no per-minute transcription price.
    swallowUsageWrite(
      recordSurfaceUsage({
        surface: "chat",
        operationId: `dictation:${crypto.randomUUID()}`,
        scopeId: "dictation",
        usage: { providerId, model, costUsd: 0, costSource: "unknown", costKnown: false },
        allowEmpty: true,
      })
    )
    if (typeof result.output?.text !== "string")
      throw new DictationError("dictation-provider-failed")
    return result.output.text.trim()
  }

  if (!live)
    return async (samples: Float32Array) => {
      const { pcmToWav } = await import("@cognia/tts/audio-response")
      return withTimeout(
        dispatch({
          model,
          language,
          extra: { maxRetries: 0 },
          audio: { bytes: new Uint8Array(pcmToWav(samples, SAMPLE_RATE)), mimeType: "audio/wav" },
        }),
        90_000,
        "dictation"
      )
    }

  // Keep at most ten seconds of 20 ms frames while the native handshake
  // completes. Never drop audio or retry the recording as a file.
  let queue!: ReadableStreamDefaultController<string>
  const audio = new ReadableStream<string>(
    {
      start(controller) {
        queue = controller
      },
    },
    { highWaterMark: 500 }
  )
  let result: Promise<string> | undefined
  let stopping = false
  const onInterim = (text: string) => {
    if (!signal.aborted && !stopping) request.onInterim(text)
  }
  return {
    push(frame, rms) {
      if (signal.aborted || stopping || (!result && rms <= 0.001)) return
      try {
        checkConsent()
        if (!result) {
          result = dispatch({ model, language, audio, onInterim })
          void result.then(() => {
            if (!stopping) fail(new DictationError("dictation-audio-ended"))
          }, fail)
        }
        if ((queue.desiredSize ?? 0) <= 0) throw new DictationError("dictation-provider-failed")
        queue.enqueue(encodeUplinkAudio(frame))
      } catch (error) {
        fail(error)
      }
    },
    async finish() {
      stopping = true
      if (!result) return ""
      checkConsent()
      queue.close()
      return withTimeout(result, 90_000, "dictation")
    },
    abort() {
      queue.error(signal.reason)
    },
  }
}

export async function startDictation(
  request: SpeechDictationRequest
): Promise<SpeechDictationSession> {
  const { signal: parent } = request
  parent.throwIfAborted()
  const language = speechLanguageForLocale(request.language).split("-")[0].toLowerCase()
  const liveRate =
    request.source === "provider"
      ? liveTranscriptionRate(request.providerId?.trim() ?? "", request.modelId?.trim() ?? "")
      : undefined
  const sampleRate = liveRate ?? SAMPLE_RATE
  const controller = new AbortController()
  const { signal } = controller
  let stream: DictationStream | undefined
  let recognize: Recognize | undefined
  let resampler: StreamingResampler | undefined
  const frames: Float32Array[] = []
  let length = 0
  let voiced = false
  let final: Promise<string> | undefined
  let released: Promise<void> | undefined

  function release() {
    return (released ??= capture.dispose())
  }

  function abort() {
    parent.removeEventListener("abort", abort)
    controller.abort(parent.reason)
    stream?.abort()
    stream = undefined
    frames.length = 0
    void release()
  }

  function fail(error: unknown) {
    if (signal.aborted) return
    if (final) {
      // stop() reports its own failure. Cancel any pending SDK work immediately.
      if (error instanceof DictationError && error.code === "dictation-consent-required") {
        controller.abort(error)
        stream?.abort()
      }
      return
    }
    abort()
    request.onError(error)
  }

  async function transcribe(recognize: Recognize) {
    signal.throwIfAborted()
    if (!voiced) return ""
    const audio = new Float32Array(length)
    let offset = 0
    for (const frame of frames) {
      audio.set(frame, offset)
      offset += frame.length
    }
    try {
      const text = await recognize(audio, signal)
      signal.throwIfAborted()
      return text
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof DictationError) throw error
      throw new DictationError("dictation-provider-failed", error)
    }
  }

  const capture = (request.openMicrophone ?? createMicCapture)({
    sampleRate,
    frameSamples: sampleRate / 50,
    deviceId: request.deviceId,
    onError: fail,
    onTrackEnded: () => fail(new DictationError("dictation-audio-ended")),
    onFrame({ samples, rms }) {
      if (signal.aborted || released) return
      resampler ??= createStreamingResampler(capture.sampleRate, sampleRate)
      const frame = resampler.process(samples)
      length += frame.length
      if (length > sampleRate * 300) return fail(new DictationError("dictation-too-long"))
      if (stream) return stream.push(frame, rms)
      frames.push(frame)
      if (rms > 0.001) voiced = true
    },
  })

  parent.addEventListener("abort", abort, { once: true })
  try {
    const engine =
      request.source === "local"
        ? await prepareWhisper(request, language, signal, fail)
        : await prepareProvider(request, language, signal, fail, !!liveRate)
    if (typeof engine === "function") recognize = engine
    else stream = engine
    signal.throwIfAborted()
    await capture.start()
    signal.throwIfAborted()
  } catch (error) {
    const reason = signal.aborted ? signal.reason : error
    abort()
    throw reason
  }

  async function finish() {
    const releasedMic = release()
    try {
      signal.throwIfAborted()
      if (stream) {
        const text = await stream.finish()
        signal.throwIfAborted()
        return text
      }
      await releasedMic
      if (!recognize) throw new DictationError("dictation-provider-required")
      return await transcribe(recognize)
    } finally {
      abort()
      await releasedMic
    }
  }

  return { abort, stop: () => (final ??= finish()) }
}
