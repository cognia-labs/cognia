/**
 * Turn-taking and adaptive interruption helpers for Live Voice (PG3).
 *
 * Preferences live inside the `speech` module's owned `liveVoice` settings
 * object via `lib/speech/settings.ts` (never raw `localStorage`), keeping
 * Settings → Speech review/reset ownership intact without breaking the frozen
 * `@cognia/plugin-contract` ABI pin.
 *
 * 1. **Turn mode**: `"vad"` (continuous hands-free server/semantic VAD) vs
 *    `"push-to-talk"` (microphone only streams while held; releasing commits the
 *    audio buffer and requests a response on providers with `supportsPushToTalk`).
 * 2. **Interruption mode**:
 *    - `"immediate"` (default): any `speech-started` cuts playback and cancels
 *      remote inference immediately.
 *    - `"confirm"`: disables server auto-cancel (`interrupt_response: false`)
 *      where supported, softly pauses local playback on `speech-started`, and
 *      escalates to full barge-in only when speech sustains past `confirmMs` or
 *      produces non-backchannel words; short noise bursts or backchannels
 *      ("嗯", "好的", "uh-huh") automatically resume playback.
 *    - `"off"`: ignores VAD barge-in while the assistant is speaking (manual
 *      interrupt or push-to-talk still works).
 * 3. **False-interruption recovery**: records the last interrupted assistant draft
 *    so the user can resume an accidentally interrupted reply with one action.
 */

import type { Experimental_RealtimeModelV4SessionConfig as RealtimeSessionConfig } from "@ai-sdk/provider"

import type { LiveVoiceCapabilities, LiveVoiceProviderId } from "./types"

export type LiveVoiceTurnMode = "vad" | "push-to-talk"
export type LiveVoiceInterruptionMode = "immediate" | "confirm" | "off"

export interface LiveVoiceTurnControlPrefs {
  turnMode: LiveVoiceTurnMode
  interruptionMode: LiveVoiceInterruptionMode
}

export const DEFAULT_LIVE_VOICE_TURN_CONTROL: Readonly<LiveVoiceTurnControlPrefs> = {
  turnMode: "vad",
  interruptionMode: "immediate",
}

/**
 * Default hold window (ms) in `"confirm"` interruption mode before soft-paused
 * assistant playback escalates into a hard remote `response-cancel`.
 */
export const DEFAULT_INTERRUPTION_CONFIRM_MS = 350

const BACKCHANNEL_PHRASES = new Set([
  // Chinese conversational acknowledgements
  "嗯",
  "嗯嗯",
  "嗯哼",
  "哦",
  "哦哦",
  "噢",
  "好",
  "好的",
  "好嘞",
  "好呀",
  "好吧",
  "对",
  "对对",
  "对的",
  "是",
  "是的",
  "行",
  "行的",
  "明白",
  "明白啦",
  "收到",
  "了解",
  "知道了",
  "继续",
  "没事",
  "没事儿",
  "呃",
  "啊",
  // English conversational acknowledgements
  "uh-huh",
  "uh huh",
  "uhuh",
  "mm-hmm",
  "mm hmm",
  "mmhmm",
  "mhm",
  "hmm",
  "hm",
  "yeah",
  "yep",
  "yup",
  "yes",
  "ok",
  "okay",
  "right",
  "sure",
  "got it",
  "i see",
  "go on",
  "continue",
  "alright",
  "all right",
])

/**
 * True when `text` is a short conversational backchannel ("嗯", "好的", "uh-huh")
 * rather than a substantive interruption that should cancel the assistant's turn.
 */
export function isBackchannelUtterance(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/^[\s.,!?~`"'()[\]{}。，！？、…—·“”‘’（）【】]+/g, "")
    .replace(/[\s.,!?~`"'()[\]{}。，！？、…—·“”‘’（）【】]+$/g, "")
    .replace(/\s+/g, " ")
  if (!normalized || normalized.length > 24) return false
  return BACKCHANNEL_PHRASES.has(normalized)
}

/** Build a safe continuation prompt when recovering from an accidental interruption. */
export function buildInterruptedReplyRecoveryPrompt(interruptedDraft: string): string {
  const snippet = interruptedDraft.trim().slice(-200)
  if (!snippet) {
    return "Please continue your previous response from where you were interrupted."
  }
  return `Sorry for the accidental interruption. Please continue your previous response right after: "${snippet}"`
}

/** Read normalized turn-taking & interruption prefs from a `liveVoice` settings object. */
export function readLiveVoiceTurnControlPrefs(liveVoice: unknown): LiveVoiceTurnControlPrefs {
  if (!liveVoice || typeof liveVoice !== "object") {
    return { ...DEFAULT_LIVE_VOICE_TURN_CONTROL }
  }
  const record = liveVoice as Partial<LiveVoiceTurnControlPrefs>
  const turnMode: LiveVoiceTurnMode = record.turnMode === "push-to-talk" ? "push-to-talk" : "vad"
  const interruptionMode: LiveVoiceInterruptionMode =
    record.interruptionMode === "confirm" || record.interruptionMode === "off"
      ? record.interruptionMode
      : "immediate"
  return { turnMode, interruptionMode }
}

/** Merge a partial turn-control preference patch onto a `liveVoice` settings object. */
export function withLiveVoiceTurnControlPrefs<T extends object>(
  liveVoice: T,
  patch: Partial<LiveVoiceTurnControlPrefs>
): T & LiveVoiceTurnControlPrefs {
  const current = readLiveVoiceTurnControlPrefs(liveVoice)
  return {
    ...liveVoice,
    turnMode:
      patch.turnMode === "push-to-talk" || patch.turnMode === "vad"
        ? patch.turnMode
        : current.turnMode,
    interruptionMode:
      patch.interruptionMode === "immediate" ||
      patch.interruptionMode === "confirm" ||
      patch.interruptionMode === "off"
        ? patch.interruptionMode
        : current.interruptionMode,
  }
}

/** Press, let go and send, or let go without sending. */
export type PushToTalkAction = "begin" | "end" | "cancel"

/** Clamp requested turn mode against the active provider's wire capabilities. */
export function resolveEffectiveTurnMode(
  requested: LiveVoiceTurnMode,
  capabilities: Pick<LiveVoiceCapabilities, "supportsPushToTalk">
): LiveVoiceTurnMode {
  if (requested === "push-to-talk" && capabilities.supportsPushToTalk === false) {
    return "vad"
  }
  return requested
}

/**
 * Build the provider-neutral `turnDetection` config shared by initial token
 * minting (`session.ts`) and mid-call updates (`controller.ts`).
 *
 * Uses `{ type: "disabled" }` (not `null`) for push-to-talk because
 * `@ai-sdk/openai` and `@ai-sdk/xai` skip `turnDetection == null` and only emit
 * wire `turn_detection: null` when `turnDetection.type === "disabled"`.
 */
export function buildLiveVoiceTurnDetection(options: {
  provider: LiveVoiceProviderId
  capabilities: Pick<LiveVoiceCapabilities, "supportsServerVad" | "supportsPushToTalk">
  turnMode: LiveVoiceTurnMode
}): RealtimeSessionConfig["turnDetection"] {
  const effectiveMode = resolveEffectiveTurnMode(options.turnMode, options.capabilities)
  if (effectiveMode === "push-to-talk") {
    return { type: "disabled" }
  }
  if (!options.capabilities.supportsServerVad) {
    return { type: "disabled" }
  }
  return {
    type: options.provider === "openai" ? "semantic-vad" : "server-vad",
  }
}

/**
 * Provider-specific VAD interruption overrides so `"confirm"` and `"off"` modes
 * do not let the server unilaterally cancel assistant audio before local
 * backchannel confirmation runs (PG3).
 */
export function buildLiveVoiceTurnProviderOptions(options: {
  provider: LiveVoiceProviderId
  capabilities: Pick<
    LiveVoiceCapabilities,
    "supportsServerVad" | "supportsPushToTalk" | "supportsNonInterruptingVad"
  >
  turnMode: LiveVoiceTurnMode
  interruptionMode: LiveVoiceInterruptionMode
}): Record<string, unknown> | undefined {
  const effectiveMode = resolveEffectiveTurnMode(options.turnMode, options.capabilities)
  if (effectiveMode === "push-to-talk" || !options.capabilities.supportsServerVad) {
    return undefined
  }
  if (options.capabilities.supportsNonInterruptingVad !== true) {
    return undefined
  }
  if (options.provider === "google") {
    return options.interruptionMode === "off"
      ? { realtimeInputConfig: { activityHandling: "NO_INTERRUPTION" } }
      : undefined
  }
  if (options.interruptionMode !== "immediate") {
    return { interruptResponse: false }
  }
  return undefined
}
