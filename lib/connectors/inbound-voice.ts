/**
 * Best-effort fallback transcription for inbound IM voice notes lacking a
 * platform-provided transcript (PG6).
 *
 * Mirrors `lib/connectors/inbound-ocr.ts` in Cognia's inbound connector
 * pipeline (`ConnectorBus.dispatchInboundFull`):
 *
 * 1. Runs AFTER admission & attachment enrichment and BEFORE trigger matching
 *    and `applyMediaModelGate` (so transcribed voice notes can trigger replies
 *    and are automatically re-gated through `hasNoLeakingPii`).
 * 2. Respects `mediaModelPolicy`: under the default `local_extract_only`, raw
 *    audio bytes NEVER leave the device to a cloud transcription provider —
 *    only a local transcription provider is permitted unless an explicit,
 *    provider-scoped `allow_cloud_binary` grant covers the target provider.
 * 3. Converts platform-specific SILK audio (`audio/silk`) to `audio/wav` via
 *    Cognia's local disposable audio worker (`lib/audio/transcode.ts`) before
 *    invoking `transcription.create`.
 * 4. Meters completed calls into Cognia's shared usage ledger
 *    (`recordSurfaceUsage`, `surface: "connector"`), and never blocks delivery
 *    on failure.
 */

import { TimeoutError, withTimeout } from "@cognia/primitives/with-timeout"
import { transcriptionSupport } from "@cognia/provider-core/operations/capability-matrix"
import { isLocalProvider } from "@cognia/provider-routing/provider-state"
import { builtInTranscriptionModels } from "@cognia/provider-types/transcription-models"

import type { ProviderOperationExecutor } from "@/lib/ai/operations/executor"
import {
  canTranscodeAudio,
  normalizeAudioMime,
  type AudioSource,
  type AudioTarget,
  type TranscodedAudio,
} from "@/lib/audio/formats"
import type { MediaModelPolicy } from "@/lib/db/connector-types"
import { recordSurfaceUsage, swallowUsageWrite } from "@/lib/db/session-usage"
import { decodeBase64 } from "@/lib/share/encoding"
import {
  segmentsToPlainText,
  type MessageSegment,
} from "@cognia/plugin-contract/types/connectors/segment"

import { appendAudit } from "./audit"

/** Voice segment widened with optional inline base64 bytes attached by media enrichment. */
export type InboundVoiceSegment = Extract<MessageSegment, { type: "voice" }> & {
  dataBase64?: string
}

export const MAX_INBOUND_VOICE_BYTES = 10 * 1024 * 1024
const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 20_000

const DATA_URL_RE = /^data:([^;,]+)?(;base64)?,(.*)$/i

export interface ExtractedVoicePayload {
  bytes: Uint8Array
  mimeType: string
}

const DEFAULT_LOCAL_TRANSCRIPTION_MODEL = "whisper-1"

function safeDecodeBase64(b64: string): Uint8Array | null {
  try {
    return decodeBase64(b64)
  } catch {
    return null
  }
}

/** Extract inline bytes and MIME type from an inbound voice segment, if present. */
export function extractInlineVoicePayload(seg: MessageSegment): ExtractedVoicePayload | null {
  if (seg.type !== "voice") return null
  if (typeof seg.transcript === "string" && seg.transcript.trim().length > 0) return null

  const voice = seg as InboundVoiceSegment
  if (typeof voice.dataBase64 === "string" && voice.dataBase64.length > 0) {
    const bytes = safeDecodeBase64(voice.dataBase64)
    if (!bytes || bytes.length === 0 || bytes.length > MAX_INBOUND_VOICE_BYTES) return null
    return {
      bytes,
      mimeType: normalizeAudioMime(voice.mimeType ?? "audio/ogg"),
    }
  }

  if (typeof voice.url === "string" && voice.url.startsWith("data:")) {
    const match = DATA_URL_RE.exec(voice.url)
    if (!match || !match[2]) return null
    const bytes = safeDecodeBase64(match[3])
    if (!bytes || bytes.length === 0 || bytes.length > MAX_INBOUND_VOICE_BYTES) return null
    return {
      bytes,
      mimeType: normalizeAudioMime(match[1] || voice.mimeType || "audio/ogg"),
    }
  }

  return null
}

/** Fast check so text-only or already-transcribed events skip provider lookup completely. */
export function hasTranscribableInboundVoice(segments: MessageSegment[]): boolean {
  return segments.some((seg) => extractInlineVoicePayload(seg) !== null)
}

export interface InboundVoiceTranscriptionTarget {
  providerId: string
  modelId: string
  isLocal: boolean
}

/**
 * Pick a transcription-capable `(providerId, modelId)` honouring the
 * conversation's `mediaModelPolicy`.
 *
 * Under `local_extract_only`, only local providers are eligible. Under
 * `allow_cloud_binary`, explicitly granted providers (or the preferred
 * provider when granted) are eligible as well.
 */
export function resolveInboundVoiceTranscriptionTarget(options: {
  mediaModelPolicy: MediaModelPolicy
  preferredProviderId?: string
  preferredModelId?: string
  grantedProviders?: readonly string[]
  localDefaultModelId?: string
  /** Whether audio sent to this provider stays on the device or its network. */
  isLocal: (providerId: string) => boolean
}): InboundVoiceTranscriptionTarget | null {
  const candidates: string[] = []
  const addCandidate = (id: string | undefined) => {
    const trimmed = id?.trim()
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed)
  }

  addCandidate(options.preferredProviderId)
  for (const provider of options.grantedProviders ?? []) addCandidate(provider)

  const allowCloud = options.mediaModelPolicy === "allow_cloud_binary"
  const grantedSet =
    options.grantedProviders && options.grantedProviders.length > 0
      ? new Set(options.grantedProviders)
      : null
  const preferredModel = options.preferredModelId?.trim() || undefined

  for (const providerId of candidates) {
    const local = options.isLocal(providerId)
    if (!local) {
      if (!allowCloud) continue
      if (grantedSet && !grantedSet.has(providerId)) continue
    }
    if (transcriptionSupport(providerId) === "unsupported") continue

    const models = builtInTranscriptionModels(providerId)
    if (models !== null) {
      const chosen = preferredModel && models.includes(preferredModel) ? preferredModel : models[0]
      return { providerId, modelId: chosen, isLocal: local }
    }

    // `builtInTranscriptionModels` returns `null` for local engines, Azure, and
    // custom deployments that name their own models. Honour configured model ids
    // (and fall back to a sensible OpenAI-compatible local Whisper id for local providers).
    const modelId =
      (providerId === options.preferredProviderId?.trim() ? preferredModel : undefined) ??
      (local ? options.localDefaultModelId?.trim() || DEFAULT_LOCAL_TRANSCRIPTION_MODEL : undefined)
    if (modelId) {
      return { providerId, modelId, isLocal: local }
    }
  }

  return null
}

export interface InboundVoiceTranscriptionDeps {
  target: InboundVoiceTranscriptionTarget | null
  mediaModelPolicy: MediaModelPolicy
  executor: Pick<ProviderOperationExecutor, "execute">
  transcode?: (input: {
    bytes: Uint8Array
    source: AudioSource
    target: AudioTarget
  }) => Promise<TranscodedAudio>
  recordUsage?: typeof recordSurfaceUsage
  timeoutMs?: number
  adapterId?: string
  onError?: (info: { error: unknown }) => void
}

/**
 * Mutate untexted inbound voice segments in place, attaching `transcript` when
 * transcription succeeds. Returns `true` when at least one segment gained a
 * transcript. Never throws and never leaks bytes past the policy gate.
 */
export async function maybeTranscribeInboundVoiceSegments(
  segments: MessageSegment[],
  deps: InboundVoiceTranscriptionDeps
): Promise<boolean> {
  const target = deps.target
  if (!target) return false
  if (!target.isLocal && deps.mediaModelPolicy !== "allow_cloud_binary") return false

  const record = deps.recordUsage ?? recordSurfaceUsage
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TRANSCRIBE_TIMEOUT_MS
  let transcribedAny = false

  for (const seg of segments) {
    const payload = extractInlineVoicePayload(seg)
    if (!payload) continue

    let audioBytes = payload.bytes
    let audioMime = payload.mimeType
    const controller = new AbortController()

    try {
      // SILK (QQ/WeChat) is not accepted directly by Whisper/cloud ASR endpoints;
      // transcode locally to WAV via Cognia's disposable worker first.
      if (audioMime === "audio/silk" && canTranscodeAudio(audioMime, "audio/wav")) {
        const transcode = deps.transcode ?? (await import("@/lib/audio/transcode")).transcodeAudio
        const converted = await transcode({
          bytes: audioBytes,
          source: { mimeType: audioMime },
          target: "wav",
        })
        audioBytes = converted.bytes
        audioMime = converted.mimeType
      }

      const result = await withTimeout(
        deps.executor.execute<
          { model: string; audio: { bytes: Uint8Array; mimeType?: string } },
          { text: string }
        >(
          {
            operationId: "transcription.create",
            providerId: target.providerId,
            scopes: ["provider:invoke"],
            surface: "renderer",
            input: {
              model: target.modelId,
              audio: { bytes: audioBytes, mimeType: audioMime },
            },
          },
          { signal: controller.signal }
        ),
        timeoutMs,
        "inbound-voice-transcription"
      )

      if (!result.ok) {
        deps.onError?.({ error: new Error(result.failure.message || result.failure.code) })
        continue
      }

      const text = typeof result.output?.text === "string" ? result.output.text.trim() : ""
      if (text.length > 0 && seg.type === "voice") {
        seg.transcript = text
        transcribedAny = true
      }

      swallowUsageWrite(
        record({
          surface: "connector",
          operationId: `connector-voice:${crypto.randomUUID()}`,
          ...(deps.adapterId ? { scopeId: deps.adapterId } : { scopeId: "connectors" }),
          usage: {
            providerId: target.providerId,
            model: target.modelId,
            costUsd: 0,
            costSource: "unknown",
            costKnown: false,
          },
          allowEmpty: true,
        })
      )
    } catch (error) {
      if (error instanceof TimeoutError) controller.abort(error)
      deps.onError?.({ error })
    }
  }
  return transcribedAny
}

export interface RunInboundVoiceTranscriptionOptions {
  mediaModelPolicy: MediaModelPolicy
  preferredProviderId?: string
  preferredModelId?: string
  grantedProviders?: readonly string[]
}

/**
 * Production wrapper invoked by `ConnectorBus.dispatchInboundFull`.
 * Best-effort: never throws, keeps `event.plainText` in sync when transcripts
 * land so keyword/regex/slash triggers see the voice text, and audits failures
 * as `adapter.error` with `reason: "voice_transcription_failed"`.
 */
export async function runInboundVoiceTranscription(
  event: {
    segments: MessageSegment[]
    plainText?: string
    adapterId?: string
    conversationKey?: string
  },
  options: RunInboundVoiceTranscriptionOptions
): Promise<boolean> {
  if (!hasTranscribableInboundVoice(event.segments)) return false

  const { useSettingsStore } = await import("@/stores/settings")
  const { settings } = useSettingsStore.getState()
  const target = resolveInboundVoiceTranscriptionTarget({
    mediaModelPolicy: options.mediaModelPolicy,
    preferredProviderId: options.preferredProviderId,
    preferredModelId: options.preferredModelId,
    grantedProviders: options.grantedProviders,
    isLocal: (providerId) => isLocalProvider(providerId, settings ?? {}),
  })
  if (!target) return false

  const { getProviderOperationExecutor } = await import("@/lib/ai/operations")
  const adapterId = event.adapterId
  const conversationKey = event.conversationKey

  const transcribed = await maybeTranscribeInboundVoiceSegments(event.segments, {
    target,
    mediaModelPolicy: options.mediaModelPolicy,
    executor: getProviderOperationExecutor(),
    adapterId,
    onError:
      adapterId != null
        ? ({ error }) => {
            void appendAudit({
              adapterId,
              kind: "adapter.error",
              at: Date.now(),
              ...(conversationKey != null ? { conversationKey } : {}),
              reason: "voice_transcription_failed",
              message: error instanceof Error ? error.message : String(error),
            })
          }
        : undefined,
  })
  if (transcribed && typeof event.plainText === "string") {
    event.plainText = segmentsToPlainText(event.segments)
  }
  return transcribed
}
