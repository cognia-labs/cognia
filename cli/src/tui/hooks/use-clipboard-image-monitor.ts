/**
 * Poll the OS clipboard for image content so the composer can advertise the
 * paste-image shortcut exactly when it would do something.
 *
 * The probe is a cheap advertised-type check (`hasClipboardImage` in
 * `../clipboard-image`) — it inspects the pasteboard's type list instead of
 * decoding an image, so a two-second cadence costs one short-lived helper
 * process per tick and never writes a temp file. The interval is `unref`ed so
 * it can never hold the process open, only one probe runs at a time, and the
 * loop stops entirely while `active` is false (overlay open, non-chat phase)
 * or no probe was supplied.
 */
import { useEffect, useRef, useState } from "react"

/** Default poll cadence — relaxed to 5s + gated by terminal focus (P08). */
export const CLIPBOARD_IMAGE_POLL_MS = 5000

export function useClipboardImageMonitor(opts: {
  /** Async image check; `undefined` disables polling entirely. */
  probe?: () => Promise<boolean>
  /** Poll only while this holds (chat phase, no modal overlay open). */
  active?: boolean
  /** Gate polling on terminal focus (from CSI ?1004h, P04/P08). Defaults to true. */
  focused?: boolean
  intervalMs?: number
}): boolean {
  const { probe, active = true, focused = true, intervalMs = CLIPBOARD_IMAGE_POLL_MS } = opts
  const enabled = active && focused
  const [ready, setReady] = useState(false)
  const probeRef = useRef(probe)
  useEffect(() => {
    probeRef.current = probe
  }, [probe])

  useEffect(() => {
    if (!enabled || !probeRef.current) return
    let cancelled = false
    let inflight = false
    const tick = () => {
      if (inflight || cancelled) return
      inflight = true
      void Promise.resolve(probeRef.current!())
        .catch(() => false)
        .then((result) => {
          inflight = false
          if (!cancelled) setReady(result === true)
        })
    }
    // Run once immediately so focus recovery detects a newly copied screenshot.
    tick()
    const timer = setInterval(tick, intervalMs)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [enabled, intervalMs])

  return enabled && ready
}
