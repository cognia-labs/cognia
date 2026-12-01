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

import { withTimeout } from "@cognia/primitives/with-timeout"
import { isLocalProviderName } from "@cognia/provider-types/local-provider"
import { builtInTranscriptionModels } from "@cognia/provider-types/transcription-models"

import type { ProviderOperationExecutor } from "@/lib/ai/operations/executor"
import {
  canTranscodeAudio,
  normalizeAudioMime,
  transcodeAudio,
  type AudioSource,
  type AudioTarget,
  type TranscodedAudio,
} from "@/lib/audio/transcode"
import type { MediaModelPolicy } from "@/lib/db/connector-types"
import { recordSurfaceUsage, swallowUsageWrite } from "@/lib/db/session-usage"
import type { MessageSegment } from "@/types/connectors/segment"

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

function decodeBase64ToBytes(b64: string): Uint8Array | null {
  try {
    if (typeof Buffer !== "undefined") {
      return new Uint8Array(Buffer.from(b64, "base64"))
    }
    const binary = atob(b64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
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
    const bytes = decodeBase64ToBytes(voice.dataBase64)
    if (!bytes || bytes.length === 0 || bytes.length > MAX_INBOUND_VOICE_BYTES) return null
    return {
      bytes,
      mimeType: normalizeAudioMime(voice.mimeType ?? "audio/ogg"),
    }
  }

  if (typeof voice.url === "string" && voice.url.startsWith("data:")) {
    const match = DATA_URL_RE.exec(voice.url)
    if (!match || !match[2]) return null
    const bytes = decodeBase64ToBytes(match[3])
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

function isLocalProvider(providerId: string): boolean {
  return isLocalProviderName(providerId as Parameters<typeof isLocalProviderName>[0])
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
  grantedProviders?: readonly string[]
  fallbackCloudProviders?: readonly string[]
}): InboundVoiceTranscriptionTarget | null {
  const candidates: string[] = []
  const addCandidate = (id: string | undefined) => {
    const trimmed = id?.trim()
    if (trimmed && !candidates.includes(trimmed)) candidates.push(trimmed)
  }

  addCandidate(options.preferredProviderId)
  for (const provider of options.grantedProviders ?? []) addCandidate(provider)
  for (const provider of options.fallbackCloudProviders ?? []) addCandidate(provider)

  const allowCloud = options.mediaModelPolicy === "allow_cloud_binary"
  const grantedSet =
    options.grantedProviders && options.grantedProviders.length > 0
      ? new Set(options.grantedProviders)
      : null

  for (const providerId of candidates) {
    const local = isLocalProvider(providerId)
    if (!local) {
      if (!allowCloud) continue
      if (grantedSet && !grantedSet.has(providerId)) continue
    }
    const models = builtInTranscriptionModels(providerId)
    if (models && models.length > 0) {
      return { providerId, modelId: models[0], isLocal: local }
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
 * transcription succeeds. Never throws and never leaks bytes past the policy gate.
 */
export async function maybeTranscribeInboundVoiceSegments(
  segments: MessageSegment[],
  deps: InboundVoiceTranscriptionDeps
): Promise<void> {
  const target = deps.target
  if (!target) return
  if (!target.isLocal && deps.mediaModelPolicy !== "allow_cloud_binary") return

  const transcode = deps.transcode ?? transcodeAudio
  const record = deps.recordUsage ?? recordSurfaceUsage
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TRANSCRIBE_TIMEOUT_MS

  for (const seg of segments) {
    const payload = extractInlineVoicePayload(seg)
    if (!payload) continue

    let audioBytes = payload.bytes
    let audioMime = payload.mimeType

    try {
      // SILK (QQ/WeChat) is not accepted directly by Whisper/cloud ASR endpoints;
      // transcode locally to WAV via Cognia's disposable worker first.
      if (audioMime === "audio/silk" && canTranscodeAudio(audioMime, "audio/wav")) {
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
        >({
          operationId: "transcription.create",
          providerId: target.providerId,
          scopes: ["provider:invoke"],
          surface: "renderer",
          input: {
            model: target.modelId,
            audio: { bytes: audioBytes, mimeType: audioMime },
          },
        }),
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
      deps.onError?.({ error })
    }
  }
}

export interface RunInboundVoiceTranscriptionOptions {
  mediaModelPolicy: MediaModelPolicy
  preferredProviderId?: string
  grantedProviders?: readonly string[]
}

/**
 * Production wrapper invoked by `ConnectorBus.dispatchInboundFull`.
 * Best-effort: never throws and audits failures as `adapter.error` with
 * `reason: "voice_transcription_failed"`.
 */
export async function runInboundVoiceTranscription(
  event: {
    segments: MessageSegment[]
    adapterId?: string
    conversationKey?: string
  },
  options: RunInboundVoiceTranscriptionOptions
): Promise<void> {
  if (!hasTranscribableInboundVoice(event.segments)) return

  const target = resolveInboundVoiceTranscriptionTarget({
    mediaModelPolicy: options.mediaModelPolicy,
    preferredProviderId: options.preferredProviderId,
    grantedProviders: options.grantedProviders,
  })
  if (!target) return

  const { getProviderOperationExecutor } = await import("@/lib/ai/operations")
  const adapterId = event.adapterId
  const conversationKey = event.conversationKey

  await maybeTranscribeInboundVoiceSegments(event.segments, {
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
}
