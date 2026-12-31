/**
 * Reference-counted hold on audio while the person is asked about a tool call.
 *
 * A realtime model can emit several function calls inside one response, so
 * several approvals can be outstanding at the same time. If each of them
 * toggled the microphone directly, the *first* one to finish would unmute while
 * the others were still waiting, and the user's answer to a pending dialog
 * would be recorded into the conversation. The gate makes suspension a count:
 * only the 0→1 and 1→0 transitions touch audio.
 *
 * **Cancel the response before muting.** Suspending the microphone while the
 * model is mid-sentence leaves it talking over a modal dialog. `response-cancel`
 * goes first so the model stops, then audio is stilled.
 *
 * The gate only says whether a hold is up. Whether the microphone is open is
 * the controller's to compute, from this and the person's own mute.
 *
 * The epoch guards the case where the user ends a session and immediately
 * starts another: a release from the old session must not end a hold of the new
 * one.
 */

export interface LiveVoiceAudioGateDeps {
  /** The first hold went up or the last one came down: recompute the microphone. */
  onSuspensionChange(): void
  /** Send `response-cancel` so the model stops talking over the dialog. */
  cancelResponse(): void
  /** Stop and flush queued assistant audio. */
  interruptPlayback(): void
}

/** Undo a single `suspend()`. Idempotent, and inert once the epoch moves on. */
export type ReleaseAudioGate = () => void

export class LiveVoiceAudioGate {
  private held = 0
  private epoch = 0

  constructor(private readonly deps: LiveVoiceAudioGateDeps) {}

  /** Number of outstanding holds. Exposed for assertions and diagnostics. */
  get holds(): number {
    return this.held
  }

  /** Whether audio is currently suspended by at least one holder. */
  get suspended(): boolean {
    return this.held > 0
  }

  /**
   * Take a hold on the microphone. The first hold stops the model and mutes;
   * subsequent holds only increment. Returns the matching release.
   */
  suspend(): ReleaseAudioGate {
    const epoch = this.epoch
    this.held += 1

    if (this.held === 1) {
      this.deps.cancelResponse()
      this.deps.interruptPlayback()
      this.deps.onSuspensionChange()
    }

    let released = false
    return () => {
      // A double release would under-count and unmute while another tool is
      // still waiting on the user.
      if (released) return
      // A release belonging to a session that has already ended must not touch
      // the microphone of the session that replaced it.
      if (epoch !== this.epoch) return
      released = true
      this.held -= 1
      if (this.held === 0) this.deps.onSuspensionChange()
    }
  }

  /**
   * Abandon every outstanding hold, because the connection it belonged to is
   * over. Reports no change: the controller either tears the microphone down or
   * recomputes it once the next connection is ready.
   */
  reset(): void {
    this.epoch += 1
    this.held = 0
  }
}

export function createLiveVoiceAudioGate(deps: LiveVoiceAudioGateDeps): LiveVoiceAudioGate {
  return new LiveVoiceAudioGate(deps)
}
