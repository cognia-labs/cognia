/**
 * Shared client-wide audio and microphone focus arbiter (BV05, BV06).
 *
 * Lives in foundation-owned `lib/runtime/` so speech/live-voice,
 * chat dictation, auto-play TTS, pet SFX, and notification chimes can
 * coordinate without violating module ownership boundaries (ADR-0250 §14).
 *
 * While any Live Voice call holds focus:
 * - Competing dictation inputs are disabled / aborted so two modes cannot
 *   capture the microphone simultaneously (BV05).
 * - Playback-oriented TTS, chat auto-play, pet SFX, and notification chimes
 *   suppress new playback until focus releases (BV06).
 */

import { acquireExclusiveWebLock } from "./exclusive-web-lock"

type FocusListener = (active: boolean) => void

const liveVoiceOwners = new Set<string>()
const liveVoiceListeners = new Set<FocusListener>()
let dictationOwner: { id: symbol; release: () => void } | null = null
const dictationListeners = new Set<FocusListener>()

function emit(listeners: Set<FocusListener>, active: boolean): void {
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
  if (!wasActive && liveVoiceOwners.size > 0) emit(liveVoiceListeners, true)

  let released = false
  return () => {
    if (released) return
    released = true
    const removed = liveVoiceOwners.delete(ownerId)
    if (removed && liveVoiceOwners.size === 0) emit(liveVoiceListeners, false)
  }
}

/** Subscribe to transitions of {@link isLiveVoiceFocusActive}. */
export function subscribeLiveVoiceFocus(listener: FocusListener): () => void {
  liveVoiceListeners.add(listener)
  return () => {
    liveVoiceListeners.delete(listener)
  }
}

export function getDictationFocusOwner(): symbol | null {
  return dictationOwner?.id ?? null
}

export function subscribeDictationFocus(listener: FocusListener): () => void {
  dictationListeners.add(listener)
  return () => {
    dictationListeners.delete(listener)
  }
}

/** Reserve the pane synchronously. The release callback also cancels a
 * pending cross-window request. Await its `ready` before prompting or starting
 * capture when Web Locks are supported. False means busy, null means the
 * lock manager failed. Other windows never queue a start. */
export function tryAcquireDictationFocus(owner: symbol) {
  if (dictationOwner || isLiveVoiceFocusActive()) return null
  const controller = new AbortController()
  function release() {
    if (dictationOwner?.release !== release) return
    dictationOwner = null
    controller.abort()
    emit(dictationListeners, false)
  }
  dictationOwner = { id: owner, release }
  emit(dictationListeners, true)

  // Keep starts synchronous in older WebViews. When an existing lock
  // manager fails, never interpret the failure as microphone ownership.
  function unavailable() {
    release()
    return null
  }
  let ready: Promise<boolean | null> | undefined
  try {
    if (typeof globalThis.navigator?.locks?.request === "function") {
      ready = acquireExclusiveWebLock("cognia:dictation", controller.signal, {
        required: true,
        ifAvailable: true,
      }).then((granted) => {
        if (!granted) release()
        return granted && !controller.signal.aborted
      }, unavailable)
    }
  } catch {
    // Accessing navigator.locks itself can be denied in a sandboxed view.
    ready = Promise.resolve(unavailable())
  }
  return Object.assign(release, { ready })
}

/** @internal Reset focus owners between unit tests. */
export function __resetLiveVoiceFocusForTests(): void {
  const wasActive = liveVoiceOwners.size > 0
  liveVoiceOwners.clear()
  if (wasActive) emit(liveVoiceListeners, false)
  dictationOwner?.release()
}
