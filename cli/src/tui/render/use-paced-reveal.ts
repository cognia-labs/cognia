/**
 * Paced reveal for streamed assistant text — a gentle "typing" cadence that
 * smooths bursty model output into a steady stream and snaps each cut to a word
 * or punctuation boundary so text never appears mid-word. Mirrors OpenCode's
 * `createPacedValue`: reveal at ~24ms, growing the chunk as the remaining text
 * shrinks (so a long backlog catches up quickly), and idle once caught up.
 *
 * The reveal is keyed by a TURN epoch, not by the text alone. Holding only a
 * character count meant a shorter second turn inherited the previous turn's
 * count and appeared whole instantly — the animation silently skipped exactly
 * the turns where it was most visible. The epoch resets it; a target that is no
 * longer an extension of what was already shown resets it too, which covers a
 * stream that was rewritten in place (an abort/retry) without needing the caller
 * to notice.
 *
 * An append reveals its first step in the render that delivers it. The text
 * arrives as a commit of its own (at most one per stream frame, see
 * `state/stream-batcher`), and Ink draws a frame for every commit: if only the
 * timer advanced the reveal, every delta cost a frame showing nothing new, then
 * a second frame from the tick. After an append the next tick waits a little
 * longer than a stream frame, so while a reply streams its commits drive the
 * reveal and the timer only fills the gaps (a stall, the end of the stream).
 *
 * When disabled (non-interactive terminal, CI, tests, or opt-out) it returns the
 * full target immediately, so non-streaming surfaces are unaffected.
 */
import { useEffect, useRef, useState } from "react"
import { nextGraphemeBoundary } from "../text/graphemes"

/** Characters a reveal may stop just after — whitespace and sentence/clause
 * punctuation — so a word is never split mid-token. */
const BOUNDARY = /[\s.,!?;:)\]}…—–]/

/**
 * Advance `n` forward to just past the next word/punctuation boundary in `text`,
 * looking ahead at most `lookahead` chars. If none is found within the window the
 * cut is advanced only to the end of its grapheme cluster.
 */
export function snapForward(text: string, n: number, lookahead = 8): number {
  if (n >= text.length) return text.length
  const limit = Math.min(text.length, n + lookahead)
  for (let i = n; i < limit; i++) {
    if (BOUNDARY.test(text[i])) return nextGraphemeBoundary(text, i)
  }
  return n === 0 ? 0 : nextGraphemeBoundary(text, n - 1)
}

/**
 * Should the reveal restart rather than continue?
 *
 * A stream only ever APPENDS, so a target that does not extend what was shown is
 * a different stream — a new turn whose epoch has not reached us yet, or an
 * in-place rewrite. Continuing there would show a prefix of the new text at the
 * old text's offset, which reads as corruption. Exported for direct testing.
 */
export function shouldResetReveal(previous: string, next: string): boolean {
  if (next.length < previous.length) return true
  return !next.startsWith(previous)
}

/**
 * Where the reveal stands after one step from `shown`: a quarter of what is
 * left (at least one character), snapped forward to a word boundary. Four steps
 * of adaptive catch-up bound the steady streaming backlog while keeping bursty
 * replies word-paced. Exported for direct testing.
 */
export function revealStep(text: string, shown: number): number {
  if (shown >= text.length) return shown
  const step = Math.max(1, Math.ceil((text.length - shown) / 4))
  return snapForward(text, Math.min(text.length, shown + step))
}

/** How much longer than a tick the reveal waits after an append before
 * ticking on its own: longer than a stream frame, so a steadily streaming reply
 * never gets a tick (and an Ink frame) between two of its commits. */
export const APPEND_TICK_DELAY_FACTOR = 1.5

export interface PacedRevealOptions {
  /** Milliseconds between reveal ticks. */
  paceMs?: number
  /**
   * Turn identity. Any change restarts the reveal from zero. Omit on surfaces
   * that render one stream for their whole lifetime.
   */
  epoch?: number
}

/**
 * Reveal `target` progressively while `enabled`; otherwise return it whole. The
 * returned string is always a prefix of `target`. As `target` grows the reveal
 * keeps pace; once it catches up the internal timer idles until more text
 * arrives.
 */
export function usePacedReveal(
  target: string,
  enabled: boolean,
  options: PacedRevealOptions = {}
): string {
  const { paceMs = 33, epoch } = options
  const [shown, setShown] = useState(() => (enabled ? 0 : target.length))
  // Previous inputs held as STATE, not refs, so the comparison below is React's
  // documented "adjust state while rendering" pattern rather than a ref read
  // during render.
  const [prevTarget, setPrevTarget] = useState(target)
  const [prevEpoch, setPrevEpoch] = useState(epoch)

  // Reset DURING render (not in an effect) so the very first frame of a new turn
  // already shows the new turn's prefix. Doing it in an effect would paint one
  // frame of the previous turn's reveal length against the new text.
  if (target !== prevTarget || epoch !== prevEpoch) {
    const restart = epoch !== prevEpoch || shouldResetReveal(prevTarget, target)
    setPrevTarget(target)
    setPrevEpoch(epoch)
    if (enabled && restart && shown !== 0) setShown(0)
    // The commit that brought the text draws it too (see the header).
    else if (enabled && !restart && target.length > prevTarget.length) {
      setShown(revealStep(target, Math.min(shown, target.length)))
    }
  }

  const latestTarget = useRef(target)
  // The target the last effect run saw, to tell an append from a tick.
  const scheduledFor = useRef(target)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    latestTarget.current = target
    const appended = target !== scheduledFor.current
    scheduledFor.current = target
    if (!enabled || shown >= target.length) return
    if (timer.current !== null) {
      // A pending tick keeps its time unless text arrived: that render already
      // advanced the reveal, so the next tick waits for the next commit.
      if (!appended) return
      clearTimeout(timer.current)
    }
    timer.current = setTimeout(
      () => {
        timer.current = null
        setShown((prev) => revealStep(latestTarget.current, prev))
      },
      appended ? paceMs * APPEND_TICK_DELAY_FACTOR : paceMs
    )
  }, [enabled, target, paceMs, shown, epoch])

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current)
      timer.current = null
    },
    [enabled, paceMs, epoch]
  )

  if (!enabled) return target
  return target.slice(0, Math.min(shown, target.length))
}
