"use client"

/**
 * Messages a paired device queued as the next turn while the Host's turn runs
 * (audit F05), held here until that turn ends.
 *
 * A `message.enqueue` sent mid-turn does not wait on the Host: its owner rail
 * dispatches it at once, into the turn that is running. So the device keeps a
 * queued message itself and sends it the moment the conversation is idle
 * again — one per turn, oldest first, each its own turn with its own reply.
 * Nothing here is merged.
 *
 * What cannot be sent is never dropped: a send that fails, a Stop, and leaving
 * the conversation all hand the held messages back to the composer
 * (`onReturn`), the way the desktop puts queued follow-ups back in the box.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import type { SteerFallbackReason } from "@/lib/chat/steer"

/**
 * How long a sent message waits to be seen running before the next one may
 * go anyway. The send itself marks the conversation busy, so this only ends
 * the wait for a turn that started and ended before the view showed it.
 */
export const TURN_START_GRACE_MS = 5_000

export interface HeldFollowUp<F> {
  id: string
  text: string
  files: readonly F[]
  /** Sent as a steer, but the running turn could not take it live. */
  fallback?: SteerFallbackReason
}

export interface UseHeldFollowUpsInput<F> {
  /** The Host's turn is running. */
  streaming: boolean
  /** Nothing can reach the Host now; held messages wait. */
  offline: boolean
  /** Send one held message as its own turn; rejects when it did not go out. */
  send: (entry: HeldFollowUp<F>) => Promise<void>
  /** Give messages back to the composer: a failed send, a Stop, the conversation closed. */
  onReturn: (entries: readonly HeldFollowUp<F>[], reason: "failed" | "stopped" | "closed") => void
}

export function useHeldFollowUps<F>({
  streaming,
  offline,
  send,
  onReturn,
}: UseHeldFollowUpsInput<F>) {
  const [held, setHeld] = useState<HeldFollowUp<F>[]>([])
  // What is held right now, for the callbacks and the unmount below.
  const heldRef = useRef(held)
  useEffect(() => {
    heldRef.current = held
  }, [held])
  const sendingRef = useRef(false)
  // Set when a held message goes out, until the turn it started is seen
  // running: only then can "idle" mean that turn is over. Without it the next
  // message could follow before the Host reported the first one's turn, and
  // reach it mid-turn.
  const awaitingTurnRef = useRef(false)
  const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Bumped when the grace period ends the wait, so the send below looks again.
  const [graceEnded, setGraceEnded] = useState(0)
  const [sending, setSending] = useState(false)
  const sendStable = useStableCallback(send)
  const returnStable = useStableCallback(onReturn)

  const hold = useCallback((entry: Omit<HeldFollowUp<F>, "id">, position: "last" | "first") => {
    const next = { ...entry, id: crypto.randomUUID() }
    setHeld((current) => (position === "first" ? [next, ...current] : [...current, next]))
    return next.id
  }, [])

  const remove = useCallback((id: string) => {
    setHeld((current) => current.filter((entry) => entry.id !== id))
  }, [])

  /** Stop: everything held goes back to the composer. */
  const returnAll = useCallback(
    (reason: "stopped") => {
      const entries = heldRef.current
      if (entries.length === 0) return
      heldRef.current = []
      setHeld([])
      returnStable(entries, reason)
    },
    [returnStable]
  )

  const dispatchHead = useCallback(
    (head: HeldFollowUp<F>) => {
      awaitingTurnRef.current = true
      setSending(true)
      setHeld((current) => current.filter((entry) => entry.id !== head.id))
      void sendStable(head)
        .then(() => {
          if (!awaitingTurnRef.current) return
          graceTimerRef.current = setTimeout(() => {
            graceTimerRef.current = null
            if (!awaitingTurnRef.current) return
            awaitingTurnRef.current = false
            setGraceEnded((count) => count + 1)
          }, TURN_START_GRACE_MS)
        })
        .catch(() => {
          awaitingTurnRef.current = false
          // The Host did not take it (the send already said why). What waited
          // behind it would most likely fail the same way, so all of it goes
          // back to the composer rather than out one failure at a time.
          const rest = heldRef.current.filter((entry) => entry.id !== head.id)
          heldRef.current = []
          setHeld([])
          returnStable([head, ...rest], "failed")
        })
        .finally(() => {
          sendingRef.current = false
          setSending(false)
        })
    },
    [returnStable, sendStable]
  )

  // The turn is over: the oldest held message starts the next one. The send
  // marks the conversation busy again, so the rest wait for that turn to end.
  useEffect(() => {
    if (streaming) {
      awaitingTurnRef.current = false
      if (graceTimerRef.current) clearTimeout(graceTimerRef.current)
      graceTimerRef.current = null
      return
    }
    if (offline || sendingRef.current || awaitingTurnRef.current) return
    const head = held[0]
    if (!head) return
    sendingRef.current = true
    // Off the effect's own pass: the send updates this hook's state.
    queueMicrotask(() => dispatchHead(head))
  }, [dispatchHead, graceEnded, held, offline, streaming])

  // Leaving the conversation: what is still held goes back onto its draft.
  useEffect(
    () => () => {
      if (graceTimerRef.current) clearTimeout(graceTimerRef.current)
      if (heldRef.current.length > 0) returnStable(heldRef.current, "closed")
    },
    [returnStable]
  )

  return { held, hold, remove, returnAll, sending }
}
