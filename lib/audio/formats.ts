/**
 * Shared byte-audio contracts, admission limits, and MIME validation helpers.
 *
 * Kept free of codec and provider imports so both the main thread and Worker
 * can validate requests and share error types.
 */

/** Maximum accepted input or encoded output byte length (20 MB). */
export const AUDIO_INPUT_LIMIT = 20_000_000
/** Maximum accepted audio duration in seconds (5 minutes). */
export const AUDIO_DURATION_LIMIT = 300
/** Maximum decoded PCM buffer budget in bytes (64 MB). */
export const DECODED_LIMIT = 64_000_000
/** Canonical output sample rate in Hz for transcoded speech audio. */
export const RATE = 24000
/** Supported output container formats for local audio transcoding. */
export type AudioTarget = "wav" | "silk"
/** Source metadata describing raw input audio bytes. */
export interface AudioSource {
  mimeType: string
  /** Required only for headerless signed little-endian PCM16. */
  sampleRate?: number
  channels?: number
}
/** Input payload passed to the local audio transcoder. */
export interface AudioTranscodeRequest {
  bytes: Uint8Array
  source: AudioSource
  target: AudioTarget
}
/** Normalized 24 kHz mono audio produced by local transcoding. */
export interface TranscodedAudio {
  bytes: Uint8Array
  mimeType: "audio/wav" | "audio/silk"
  sampleRate: 24000
  channels: 1
  durationSec: number
}
/** Structured error thrown when audio admission, decoding, or encoding fails. */
export class AudioTranscodeError extends Error {
  constructor(
    readonly code: "unsupported" | "malformed" | "limit" | "busy" | "timeout" | "unavailable",
    message: string
  ) {
    super(message)
    this.name = "AudioTranscodeError"
  }
}
/** Throw an `AudioTranscodeError` with the given failure code and message. */
export function fail(code: AudioTranscodeError["code"], message: string): never {
  throw new AudioTranscodeError(code, message)
}
/** Strip MIME parameters and map common audio aliases to canonical MIME types. */
export function normalizeAudioMime(mime: string): string {
  const value = mime.split(";")[0].trim().toLowerCase()
  return (
    (
      {
        "audio/mp3": "audio/mpeg",
        "audio/x-wav": "audio/wav",
        "audio/x-silk": "audio/silk",
        "audio/opus": "audio/ogg",
        "audio/x-flac": "audio/flac",
        "audio/x-aac": "audio/aac",
        "audio/aacp": "audio/aac",
        "audio/m4a": "audio/mp4",
        "audio/x-m4a": "audio/mp4",
      } as Record<string, string>
    )[value] ?? value
  )
}
/** Return true when `sourceMime` can be transcoded locally into `targetMime`. */
export function canTranscodeAudio(sourceMime: string, targetMime: string): boolean {
  return (
    [
      "audio/mpeg",
      "audio/wav",
      "audio/ogg",
      "audio/flac",
      "audio/pcm",
      "audio/silk",
      "audio/aac",
      "audio/mp4",
    ].includes(normalizeAudioMime(sourceMime)) &&
    ["audio/wav", "audio/silk"].includes(normalizeAudioMime(targetMime))
  )
}
/** Validate input byte bounds and source/target MIME support before transcoding. */
export function validateAudioRequest(input: AudioTranscodeRequest): void {
  if (!input || !(input.bytes instanceof Uint8Array) || !input.bytes.length)
    fail("malformed", "Audio bytes are empty")
  if (input.bytes.length > AUDIO_INPUT_LIMIT) fail("limit", "Audio input exceeds 20 MB")
  if (
    typeof input.source?.mimeType !== "string" ||
    !["wav", "silk"].includes(input.target) ||
    !canTranscodeAudio(input.source.mimeType, `audio/${input.target}`)
  )
    fail("unsupported", "Unsupported audio conversion format")
}
/** Decoded planar float PCM audio chunk emitted by codec decoders. */
export interface DecodedAudio {
  channelData: Float32Array[]
  sampleRate: number
  errors?: unknown[]
}
