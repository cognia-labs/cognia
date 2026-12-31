/**
 * Provider-neutral reducer for live-voice conversation state.
 *
 * Consumes the AI SDK's normalized `RealtimeModelV4ServerEvent` union, so every
 * vendor's dotted wire names (`response.output_audio_transcript.delta` and
 * friends) have already been mapped by the adapter.
 *
 * Two invariants this file must keep:
 *
 * 1. **Pure.** No audio, no sockets, no tool execution. The controller watches
 *    the same event stream for those effects. That keeps every state
 *    transition testable without a Web Audio graph.
 *
 * 2. **Referentially stable.** An event that changes nothing returns the *same*
 *    state object. `useSyncExternalStore` re-renders on identity change, so
 *    returning a fresh object per ignored event would spin the UI — and the
 *    high-rate events here (`audio-delta` at ~50/s) are exactly the ignored
 *    ones.
 *
 * Transcripts pass through the fail-closed PII gate before they can reach the
 * UI or be persisted: audio cannot be screened before transcription, so the
 * resulting text is the first place a gate can act.
 */

import type { Experimental_RealtimeModelV4ServerEvent as RealtimeServerEvent } from "@ai-sdk/provider"
import { hasNoLeakingPii, hasNoLeakingPiiDeep, redactText } from "@cognia/redact"
import {
  classifyProviderErrorInfo,
  isTransientErrorClass,
} from "@cognia/provider-routing/error-classifier"
import type { LiveVoiceAudioLifecycleInfo } from "./audio-lifecycle"
import type { LiveVoiceInterruptionMode, LiveVoiceTurnMode } from "./turn-control"
import type { LiveVoiceMetrics, LiveVoiceUsageSummary } from "./usage"

export type LiveVoicePhase =
  | "idle"
  | "connecting"
  | "reconnecting"
  | "listening"
  | "speaking"
  | "thinking"
  | "responding"
  | "error"

export type LiveVoiceErrorCode =
  | "device-permission"
  | "device-unavailable"
  | "authentication"
  | "rate-limit"
  | "connection-timeout"
  | "network"
  | "session-expired"
  | "provider-error"

export interface LiveVoiceErrorInfo {
  code: LiveVoiceErrorCode
  message: string
  retryable: boolean
}

export interface LiveVoiceTurn {
  id: string
  role: "user" | "assistant"
  text: string
}

export interface LiveVoiceState {
  phase: LiveVoicePhase
  turns: LiveVoiceTurn[]
  assistantDraft: string
  /** Screened in-progress user speech transcript (e.g. Gemini `finished: false`). */
  userDraft?: string
  muted: boolean
  /** True while the microphone is shut because a tool's approval is being asked. */
  microphoneHeld?: boolean
  /** True when a cold reconnect had to truncate older turns to stay within context limits. */
  contextTruncated?: boolean
  error?: string
  errorInfo?: LiveVoiceErrorInfo
  reconnect?: { attempt: number; maxAttempts: number }
  /** Accumulated call token/duration usage reported by the provider (PG4). */
  usage?: LiveVoiceUsageSummary
  /** Live call quality & latency metrics (PG4). */
  metrics?: LiveVoiceMetrics
  /** Current turn-taking mode (`vad` or `push-to-talk`, PG3). */
  turnMode?: LiveVoiceTurnMode
  /** True while the user is holding push-to-talk (PG3). */
  pushToTalkActive?: boolean
  /** Barge-in handling policy (`immediate` | `confirm` | `off`, PG3). */
  interruptionMode?: LiveVoiceInterruptionMode
  /** Last assistant draft cut short by barge-in, enabling one-click recovery (PG3). */
  interruptedAssistantDraft?: string
  /** Mobile/desktop app & audio-route lifecycle state (PG5). */
  audioLifecycle?: LiveVoiceAudioLifecycleInfo
}

export function createInitialLiveVoiceState(): LiveVoiceState {
  return { phase: "idle", turns: [], assistantDraft: "", muted: false }
}

/** Fail-closed PII boundary shared by every live-voice text path. */
export function screenLiveVoiceText(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (hasNoLeakingPii(trimmed)) return trimmed
  const redacted = redactText(trimmed).redacted.trim()
  return redacted && hasNoLeakingPii(redacted) ? redacted : null
}

/**
 * Fail-closed PII boundary for incremental streaming subtitles.
 * Preserves whitespace boundaries between deltas when safe, redacts inline PII
 * immediately before it reaches React state, and clears to empty if redaction
 * still cannot prove the string safe.
 */
export function screenLiveVoiceStreamingText(text: string): string {
  if (!text) return ""
  if (!text.trim()) return text
  if (hasNoLeakingPii(text)) return text
  const redacted = redactText(text).redacted
  return hasNoLeakingPii(redacted) ? redacted : ""
}

/** Fail closed at structured outbound boundaries, including nested tool metadata. */
export function assertLiveVoicePayloadPiiSafe(payload: unknown): void {
  if (!hasNoLeakingPiiDeep(payload)) {
    throw new Error("live voice payload was rejected by the PII redaction gate")
  }
}

export interface ClassifyLiveVoiceErrorOptions {
  /**
   * Separates local microphone capture failures from remote provider errors so
   * a 403 "permission denied" from an API endpoint is classified as
   * `authentication` (allowing provider fallback) rather than `device-permission`.
   */
  stage?: "capture" | "provider"
}

/** Normalize browser, transport and provider failures into stable UI codes. */
export function classifyLiveVoiceError(
  error: Error,
  options?: ClassifyLiveVoiceErrorOptions
): LiveVoiceErrorInfo {
  const stage = options?.stage
  const message = error.message || error.name || "Realtime voice session failed"

  const isExplicitMicPermission =
    error.name === "NotAllowedError" ||
    /notallowed|microphone.{0,16}denied|denied.{0,16}microphone|audio.{0,16}permission|permission.{0,16}(?:microphone|audio)/i.test(
      message
    )
  const isExplicitMicUnavailable =
    error.name === "NotFoundError" || error.name === "OverconstrainedError"

  if (isExplicitMicPermission) {
    return { code: "device-permission", message, retryable: false }
  }
  if (isExplicitMicUnavailable) {
    return { code: "device-unavailable", message, retryable: true }
  }

  if (stage !== "provider") {
    const looksLikeProviderAuth =
      /(?:^|\b)(?:401|403|forbidden|unauthorized|api[ _-]?key|credential|billing|quota)(?:\b|$)/i.test(
        message
      )
    if (
      (stage === "capture" && /permission|denied/i.test(message)) ||
      (!looksLikeProviderAuth && /permission/i.test(message))
    ) {
      return { code: "device-permission", message, retryable: false }
    }
    if (stage === "capture" && /microphone|device|audio input|track ended/i.test(message)) {
      return { code: "device-unavailable", message, retryable: true }
    }
  }

  if (/session.{0,12}(expired|closed)|token.{0,12}expired/i.test(message)) {
    return { code: "session-expired", message, retryable: true }
  }
  if (/connection (?:was )?(?:lost|closed)|websocket|network|offline|ECONNRESET/i.test(message)) {
    return { code: "network", message, retryable: true }
  }
  const { errorClass } = classifyProviderErrorInfo(message)
  if (
    errorClass === "auth" ||
    (stage === "provider" && /permission|forbidden|unauthorized|403|401/i.test(message))
  ) {
    return { code: "authentication", message, retryable: false }
  }
  if (errorClass === "rate-limit") {
    return { code: "rate-limit", message, retryable: true }
  }
  if (errorClass === "timeout") {
    return { code: "connection-timeout", message, retryable: true }
  }
  if (errorClass === "network" || errorClass === "server-error") {
    return { code: "network", message, retryable: isTransientErrorClass(errorClass) }
  }
  return { code: "provider-error", message, retryable: false }
}

/**
 * The conversation-unique id of a provider item.
 *
 * Provider item ids are only unique within one connection: Gemini's mapper
 * numbers its items from zero on every socket, so `google-input-0` after a
 * reconnect is a different utterance from `google-input-0` before it. Keying
 * turns by the raw id let the second replace the first. The scope is the
 * connection the item arrived on; without one the raw id is used as-is.
 */
export function liveVoiceTurnId(scope: string | undefined, itemId: string): string {
  return scope ? `${scope}:${itemId}` : itemId
}

function upsertTurn(turns: LiveVoiceTurn[], next: LiveVoiceTurn): LiveVoiceTurn[] {
  const index = turns.findIndex((turn) => turn.id === next.id)
  if (index < 0) return [...turns, next]
  const copy = [...turns]
  copy[index] = next
  return copy
}

/**
 * Fold one normalized server event into the conversation state.
 *
 * Returns `state` unchanged (same reference) for events that carry no UI
 * meaning — audio deltas, item bookkeeping, tool-call argument streaming.
 *
 * `options.turnScope` names the connection the event arrived on (see
 * {@link liveVoiceTurnId}); the controller passes it so turns from different
 * connections of one call never share an id. An options object rather than a
 * bare string, so the function stays safe to hand to `Array.prototype.reduce`
 * (whose third argument is the index).
 */
function isIncompleteInputTranscription(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false
  const record = raw as {
    inputTranscription?: { finished?: unknown }
    serverContent?: { inputTranscription?: { finished?: unknown } }
  }
  return (
    record.inputTranscription?.finished === false ||
    record.serverContent?.inputTranscription?.finished === false
  )
}

function responseFailureMessage(raw: unknown): string {
  if (raw && typeof raw === "object") {
    const record = raw as {
      response?: {
        status_details?: { error?: { message?: unknown }; reason?: unknown }
      }
      status_details?: { error?: { message?: unknown }; reason?: unknown }
    }
    const details = record.response?.status_details ?? record.status_details
    if (typeof details?.error?.message === "string" && details.error.message.trim()) {
      return details.error.message.trim()
    }
    if (typeof details?.reason === "string" && details.reason.trim()) {
      return `Realtime response failed: ${details.reason.trim()}`
    }
  }
  return "Realtime response failed"
}

export function reduceLiveVoiceServerEvent(
  state: LiveVoiceState,
  event: RealtimeServerEvent,
  options?: { turnScope?: string }
): LiveVoiceState {
  const turnScope = typeof options === "object" ? options?.turnScope : undefined
  switch (event.type) {
    case "session-created":
    case "session-updated":
      return state.phase === "listening" && !state.error
        ? state
        : {
            ...state,
            phase: "listening",
            error: undefined,
            errorInfo: undefined,
            reconnect: undefined,
          }

    case "speech-started":
      // The user started talking. Barge-in: whatever the assistant was part-way
      // through saying is no longer what the conversation contains.
      return {
        ...state,
        phase: "speaking",
        assistantDraft: "",
        userDraft: undefined,
        error: undefined,
        errorInfo: undefined,
      }

    case "speech-stopped":
      return { ...state, phase: "thinking" }

    case "response-created":
      return { ...state, phase: "responding", error: undefined, errorInfo: undefined }

    case "response-done": {
      if (event.status === "failed") {
        const classified = classifyLiveVoiceError(new Error(responseFailureMessage(event.raw)), {
          stage: "provider",
        })
        const errorInfo: LiveVoiceErrorInfo =
          classified.code === "authentication" ? classified : { ...classified, retryable: true }
        return {
          ...state,
          phase: "error",
          assistantDraft: "",
          error: errorInfo.message,
          errorInfo,
        }
      }
      if (event.status === "cancelled" || event.status === "incomplete") {
        const nextPhase = state.phase === "speaking" ? "speaking" : "listening"
        return state.phase === nextPhase && !state.assistantDraft
          ? state
          : { ...state, phase: nextPhase, assistantDraft: "" }
      }
      return { ...state, phase: "listening" }
    }

    case "input-transcription-completed": {
      if (isIncompleteInputTranscription(event.raw)) {
        const screenedDraft = screenLiveVoiceStreamingText(event.transcript ?? "").trim()
        if (!screenedDraft) {
          return state.userDraft ? { ...state, userDraft: undefined } : state
        }
        return state.userDraft === screenedDraft ? state : { ...state, userDraft: screenedDraft }
      }
      const text = screenLiveVoiceText(event.transcript ?? "")
      if (!text) return state.userDraft ? { ...state, userDraft: undefined } : state
      return {
        ...state,
        userDraft: undefined,
        turns: upsertTurn(state.turns, {
          id: liveVoiceTurnId(turnScope, event.itemId),
          role: "user",
          text,
        }),
      }
    }

    case "audio-transcript-delta":
    case "text-delta": {
      if (!event.delta) return state
      const nextDraft = screenLiveVoiceStreamingText(state.assistantDraft + event.delta)
      return {
        ...state,
        phase: "responding",
        assistantDraft: nextDraft,
      }
    }

    case "audio-transcript-done":
    case "text-done": {
      const complete = event.type === "audio-transcript-done" ? event.transcript : event.text
      const raw = (complete ?? state.assistantDraft).trim()
      if (!raw) return state.assistantDraft ? { ...state, assistantDraft: "" } : state

      const text = screenLiveVoiceText(raw)
      if (!text) return { ...state, assistantDraft: "" }
      return {
        ...state,
        assistantDraft: "",
        turns: upsertTurn(state.turns, {
          id: liveVoiceTurnId(turnScope, event.itemId),
          role: "assistant",
          text,
        }),
      }
    }

    case "error": {
      const errorInfo = classifyLiveVoiceError(
        new Error(event.message || "Realtime voice session failed"),
        { stage: "provider" }
      )
      return {
        ...state,
        phase: "error",
        error: errorInfo.message,
        errorInfo,
      }
    }

    default:
      // audio-delta, audio-done, output-item-*, content-part-*, audio-committed,
      // conversation-item-added, function-call-arguments-*, custom — all handled
      // by the controller, none of them change conversation state.
      return state
  }
}
