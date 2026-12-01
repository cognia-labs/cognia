/**
 * Shared client-wide audio and microphone focus arbiter (BV05, BV06).
 *
 * Lives in foundation-owned `lib/runtime/` (zero imports) so speech/live-voice,
 * chat dictation, auto-play TTS, pet SFX, and notification chimes can
 * coordinate without violating module ownership boundaries (ADR-0250 §14).
 *
 * While any Live Voice call holds focus:
 * - Competing dictation inputs are disabled / aborted so two modes cannot
 *   capture the microphone simultaneously (BV05).
 * - Playback-oriented TTS, chat auto-play, pet SFX, and notification chimes
 *   suppress new playback until focus releases (BV06).
 */

type LiveVoiceFocusListener = (active: boolean) => void

const liveVoiceOwners = new Set<string>()
const listeners = new Set<LiveVoiceFocusListener>()

function emit(active: boolean): void {
  for (const listener of [...listeners]) {
    try {
      listener(active)
    } catch {
      // One failing listener must not prevent other audio consumers from
      // seeing the focus transition.
    }
  }
}

/** True while a Live Voice session is starting or active on this client. */
export function isLiveVoiceFocusActive(): boolean {
  return liveVoiceOwners.size > 0
}

/**
 * Claim exclusive live-voice audio/microphone focus for `ownerId`.
 * Returns an idempotent release callback.
 */
export function acquireLiveVoiceFocus(ownerId: string): () => void {
  const wasActive = liveVoiceOwners.size > 0
  liveVoiceOwners.add(ownerId)
  if (!wasActive && liveVoiceOwners.size > 0) emit(true)

  let released = false
  return () => {
    if (released) return
    released = true
    const removed = liveVoiceOwners.delete(ownerId)
    if (removed && liveVoiceOwners.size === 0) emit(false)
  }
}

/** Subscribe to transitions of {@link isLiveVoiceFocusActive}. */
export function subscribeLiveVoiceFocus(listener: LiveVoiceFocusListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** @internal Reset focus owners and listeners between unit tests. */
export function __resetLiveVoiceFocusForTests(): void {
  const wasActive = liveVoiceOwners.size > 0
  liveVoiceOwners.clear()
  if (wasActive) emit(false)
}
