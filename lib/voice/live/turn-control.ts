/**
 * Turn-taking and adaptive interruption helpers for Live Voice (PG3).
 *
 * Separates three user-facing controls without touching persisted plugin-contract
 * settings schemas:
 *
 * 1. **Turn mode**: `"vad"` (continuous hands-free server/semantic VAD) vs
 *    `"push-to-talk"` (microphone only streams while held; releasing commits the
 *    audio buffer and requests a response).
 * 2. **Interruption mode**:
 *    - `"immediate"` (default): any `speech-started` cuts playback and cancels
 *      remote inference immediately.
 *    - `"confirm"`: `speech-started` while the assistant is speaking softly pauses
 *      local playback first, escalating to full barge-in only when speech sustains
 *      past `confirmMs` or produces non-backchannel words; short noise bursts or
 *      backchannels ("嗯", "好的", "uh-huh") automatically resume playback.
 *    - `"off"`: ignores VAD barge-in while the assistant is speaking (manual
 *      interrupt or push-to-talk still works).
 * 3. **False-interruption recovery**: records the last interrupted assistant draft
 *    so the user can resume an accidentally interrupted reply with one action.
 */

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

const STORAGE_KEY = "cognia:live-voice:turn-control"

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

export function loadLiveVoiceTurnControlPrefs(): LiveVoiceTurnControlPrefs {
  try {
    if (typeof globalThis.localStorage === "undefined") {
      return { ...DEFAULT_LIVE_VOICE_TURN_CONTROL }
    }
    const raw = globalThis.localStorage.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_LIVE_VOICE_TURN_CONTROL }
    const parsed = JSON.parse(raw) as Partial<LiveVoiceTurnControlPrefs>
    const turnMode: LiveVoiceTurnMode = parsed.turnMode === "push-to-talk" ? "push-to-talk" : "vad"
    const interruptionMode: LiveVoiceInterruptionMode =
      parsed.interruptionMode === "confirm" || parsed.interruptionMode === "off"
        ? parsed.interruptionMode
        : "immediate"
    return { turnMode, interruptionMode }
  } catch {
    return { ...DEFAULT_LIVE_VOICE_TURN_CONTROL }
  }
}

export function saveLiveVoiceTurnControlPrefs(prefs: LiveVoiceTurnControlPrefs): void {
  try {
    if (typeof globalThis.localStorage === "undefined") return
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    // Storage unavailable (private mode / quota) — keep in-memory selection only.
  }
}
