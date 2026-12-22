// The `speech` capability port (ADR-0250 §14, M3's first port): reading text
// aloud, synthesising audio to send, and what the chat needs to know about a
// live voice session. The kernel declares it here; the speech module
// (`lib/speech/module.ts`) provides it. Users ask `lib/modules/ports.ts` for
// `"speech"` and never import `lib/tts/` or `lib/voice/`.
//
// Every method reads the person's speech settings and provider keys itself,
// so a user passes only what it knows: the text, whose voice, and its own id.

import type { TTSOrchestratorState, TTSSynthesisResult } from "@cognia/tts/tts-orchestrator"
import type { Ruleset } from "@cognia/plugin-contract/lib/claude/permissions/ruleset"
import type { CharacterVoiceSource } from "@/lib/plugin/character-pack/character-voice"

/** Whose voice reads: a character's voice profile overlays the person's voice. */
export type SpeechVoice = CharacterVoiceSource | null | undefined

/** The one read-aloud player every surface shares (one utterance at a time). */
export interface SpeechReadAloud {
  /** What is playing now, and for which surface and id. */
  getState(): TTSOrchestratorState
  /** Subscribe to every state change. Returns the unsubscribe function. */
  subscribe(listener: (state: TTSOrchestratorState) => void): () => void
  /** Stop whatever is playing. */
  stop(): void
  /** Read a chat message; `messageId` becomes the active source id. Empty text does nothing. */
  speakChatMessage(args: {
    messageId: string
    text: string
    character?: SpeechVoice
  }): Promise<void>
  /** Read a chat message while it streams, starting before the text is complete. */
  speakChatMessageStream(
    tokens: AsyncIterable<string>,
    args: { messageId: string; character?: SpeechVoice }
  ): Promise<void>
  /** Read a desktop selection; `candidateId` becomes the active source id. */
  speakSelection(args: {
    candidateId: string
    text: string
    beforeStart?: () => void | Promise<void>
  }): Promise<void>
  /** Stop reading the selection, if it is still the one playing. */
  stopSelection(candidateId: string): void
  /**
   * Follow one selection's reading: `playing: true` with its progress while it
   * plays, then `playing: false` once, when it ends or is replaced.
   */
  watchSelection(
    candidateId: string,
    onChange: (update: { playing: boolean; progress?: number; error?: string }) => void
  ): () => void
}

/** A buffered synthesis, for audio that leaves the device (a connector's voice message). */
export interface SpeechSynthesisRequest {
  text: string
  character?: SpeechVoice
  signal?: AbortSignal
  /** Asked before any text reaches a provider; a refusal fails the synthesis. */
  approveText?: (text: string) => boolean
}

/** What the chat must know about live voice sessions it does not run. */
export interface SpeechLive {
  /** Whether an approval request id belongs to a live voice session's tool call. */
  isToolApprovalRequest(requestId: string): boolean
  /**
   * "Always allow" for a live voice tool: the session stops asking now, and the
   * returned rules allow the tool from then on (the caller saves them).
   * Per-call tools refuse standing grants and return `rules` unchanged.
   */
  allowToolAlways(
    sessionId: string,
    toolName: string,
    rules: Ruleset | undefined,
    options?: { input?: Record<string, unknown>; requiresPerCall?: boolean }
  ): Ruleset
}

/** What an engine asks of the microphone it opens. */
export interface SpeechMicrophoneOptions {
  sampleRate: number
  frameSamples: number
  deviceId?: string
  onFrame(frame: { samples: Float32Array; rms: number }): void
  onError(error: Error): void
  onTrackEnded(): void
}

export interface SpeechMicrophone {
  /** The rate its frames really have. Settled by the first frame. */
  readonly sampleRate: number
  start(): Promise<void>
  dispose(): Promise<void>
}

/** Only an explicitly authorized live provider receives audio during capture. File providers wait for stop. */
export interface SpeechDictationRequest {
  source: "local" | "provider"
  language: string
  deviceId?: string
  providerId?: string
  modelId?: string
  /** Personal dictionary entries stay local. The caller applies corrections to the transcript. */
  hotwords?: readonly string[]
  signal: AbortSignal
  /** Record somewhere other than this window's own microphone (the pet card's). */
  openMicrophone?(options: SpeechMicrophoneOptions): SpeechMicrophone
  /** Replaces the previous preview. File providers receive only the final recording. */
  onInterim(text: string): void
  /** Fatal errors during capture. Startup and finalization reject their respective promises. */
  onError(error: unknown): void
}

export interface SpeechDictationSession {
  /** Release the microphone immediately and return one final transcript. */
  stop(): Promise<string>
  /** Discard the recording and cancel any in-flight recognition. */
  abort(): void
}

export interface SpeechPort {
  dictation: {
    start(request: SpeechDictationRequest): Promise<SpeechDictationSession>
  }
  readAloud: SpeechReadAloud
  synthesize(request: SpeechSynthesisRequest): Promise<TTSSynthesisResult>
  live: SpeechLive
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    speech: SpeechPort
  }
}
