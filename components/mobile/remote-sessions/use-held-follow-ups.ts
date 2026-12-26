"use client"

/**
 * Messages a paired device queued as the next turn while the Host's turn runs
 * (audit F05).
 *
 * A Host that advertises `host_state_enqueue_after_turn` holds a
 * `message.enqueue` sent mid-turn until that turn ends, so each queued message
 * goes out at once (`afterTurnOnHost`) and stays listed here as waiting until
 * its row reaches the transcript (`isShown`). Kept on the Host, it survives
 * this app closing.
 *
 * An older Host's owner rail hands such a send to its runtime at once, which
 * cuts the running turn short. For it the device keeps a queued message
 * itself and sends it the moment the conversation is idle again: one per
 * turn, oldest first, each its own turn with its own reply.
 *
 * Nothing here is merged, and what the device still holds is never dropped: a
 * send that fails, a Stop, and leaving the conversation all hand it back to the
 * composer (`onReturn`), the way the desktop puts queued follow-ups back in
 * the box. A message already on the Host is the Host's to run, and so is one
 * whose send is still in flight: the Host may already have it, so only the
 * send failing gives it back, once.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import type { SteerFallbackReason } from "@/lib/chat/steer"

/**
 * How long a sent message waits to be seen running before the next one may
 * go anyway (older Hosts). The send itself marks the conversation busy, so this
 * only ends the wait for a turn that started and ended before the view showed
 * it.
 */
export const TURN_START_GRACE_MS = 5_000

export interface HeldFollowUp<F> {
  id: string
  /** The id the message is sent under, so its transcript row can be recognised. */
  messageId: string
  text: string
  files: readonly F[]
  /** Sent as a steer, but the running turn could not take it live. */
  fallback?: SteerFallbackReason
  /** Already on the Host, waiting there for its turn. */
  sent?: true
}

export interface UseHeldFollowUpsInput<F> {
  /** The Host's turn is running. */
  streaming: boolean
  /** Nothing can reach the Host now; held messages wait. */
  offline: boolean
  /** The Host holds a message sent mid-turn until the turn ends: send at once. */
  afterTurnOnHost?: boolean
  /** Whether the message `messageId` has reached the transcript (or was refused there). */
  isShown?: (messageId: string) => boolean
  /** Send one held message as its own turn; rejects when it did not go out. */
  send: (entry: HeldFollowUp<F>) => Promise<void>
  /** Give messages back to the composer: a failed send, a Stop, the conversation closed. */
  onReturn: (entries: readonly HeldFollowUp<F>[], reason: "failed" | "stopped" | "closed") => void
}

export function useHeldFollowUps<F>({
  streaming,
  offline,
  afterTurnOnHost = false,
  isShown,
  send,
  onReturn,
}: UseHeldFollowUpsInput<F>) {
  const [entries, setEntries] = useState<HeldFollowUp<F>[]>([])
  // What is listed right now, for the callbacks and the unmount below.
  const entriesRef = useRef(entries)
  useEffect(() => {
    entriesRef.current = entries
  }, [entries])
  const sendingRef = useRef(false)
  // The entry whose send to a Host that waits for the turn is in flight. It is
  // still listed (not yet `sent`), but Stop, remove and leaving must not give
  // it back: the Host may already hold it. The send's own failure returns it.
  const inFlightIdRef = useRef<string | null>(null)
  // The same entry for the list to draw: it cannot be dropped while it goes out.
  const [inFlightId, setInFlightId] = useState<string | null>(null)
  const deviceHolds = useCallback(
    (entry: HeldFollowUp<F>) => !entry.sent && entry.id !== inFlightIdRef.current,
    []
  )
  // Older Hosts: set when a held message goes out, until the turn it started
  // is seen running. Only then can "idle" mean that turn is over; without it
  // the next message could follow before the Host reported the first one's
  // turn, and reach it mid-turn.
  const awaitingTurnRef = useRef(false)
  const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Bumped when the grace period ends the wait, so the send below looks again.
  const [graceEnded, setGraceEnded] = useState(0)
  const [sending, setSending] = useState(false)
  const sendStable = useStableCallback(send)
  const returnStable = useStableCallback(onReturn)
  const shown = useStableCallback((messageId: string) => isShown?.(messageId) === true)

  const hold = useCallback(
    (entry: Omit<HeldFollowUp<F>, "id" | "messageId" | "sent">, position: "last" | "first") => {
      const next: HeldFollowUp<F> = {
        ...entry,
        id: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
      }
      setEntries((current) => {
        // A sent message that has arrived is no longer waiting.
        const listed = current.filter((item) => !item.sent || !shown(item.messageId))
        return position === "first" ? [next, ...listed] : [...listed, next]
      })
      return next.id
    },
    [shown]
  )

  /** Drop one message the device still holds; one on (or on its way to) the Host stays. */
  const remove = useCallback(
    (id: string) => {
      setEntries((current) => current.filter((entry) => entry.id !== id || !deviceHolds(entry)))
    },
    [deviceHolds]
  )

  /** Stop: everything the device still holds goes back to the composer. Returns it, in order. */
  const returnAll = useCallback(
    (reason: "stopped"): readonly HeldFollowUp<F>[] => {
      const unsent = entriesRef.current.filter(deviceHolds)
      if (unsent.length === 0) return unsent
      const kept = entriesRef.current.filter((entry) => !deviceHolds(entry))
      entriesRef.current = kept
      setEntries(kept)
      returnStable(unsent, reason)
      return unsent
    },
    [deviceHolds, returnStable]
  )

  const dispatchHead = useCallback(
    (head: HeldFollowUp<F>, keepAsSent: boolean) => {
      if (!keepAsSent) awaitingTurnRef.current = true
      else {
        inFlightIdRef.current = head.id
        setInFlightId(head.id)
      }
      setSending(true)
      if (!keepAsSent) setEntries((current) => current.filter((entry) => entry.id !== head.id))
      void sendStable(head)
        .then(() => {
          if (keepAsSent) {
            const markSent = (list: HeldFollowUp<F>[]) =>
              list.map((entry) => (entry.id === head.id ? { ...entry, sent: true as const } : entry))
            // The ref too: `finally` ends the in-flight mark before React
            // renders, and a Stop in between must already see it as sent.
            entriesRef.current = markSent(entriesRef.current)
            setEntries(markSent)
            return
          }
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
          // behind it would most likely fail the same way, so all the device
          // holds goes back to the composer rather than out one failure at a
          // time. Messages already on the Host stay listed.
          inFlightIdRef.current = null
          const unsent = entriesRef.current.filter(
            (entry) => !entry.sent && entry.id !== head.id
          )
          const kept = entriesRef.current.filter((entry) => entry.sent)
          entriesRef.current = kept
          setEntries(kept)
          returnStable([head, ...unsent], "failed")
        })
        .finally(() => {
          if (inFlightIdRef.current === head.id) inFlightIdRef.current = null
          setInFlightId((current) => (current === head.id ? null : current))
          sendingRef.current = false
          setSending(false)
        })
    },
    [returnStable, sendStable]
  )

  // Send the oldest message the device holds: at once to a Host that waits
  // for the turn itself; otherwise once the turn is over, when the send marks
  // the conversation busy again and the rest wait for that turn to end.
  useEffect(() => {
    if (!afterTurnOnHost && streaming) {
      awaitingTurnRef.current = false
      if (graceTimerRef.current) clearTimeout(graceTimerRef.current)
      graceTimerRef.current = null
      return
    }
    if (offline || sendingRef.current) return
    if (!afterTurnOnHost && awaitingTurnRef.current) return
    const head = entries.find((entry) => !entry.sent)
    if (!head) return
    sendingRef.current = true
    // Off the effect's own pass: the send updates this hook's state.
    queueMicrotask(() => dispatchHead(head, afterTurnOnHost))
  }, [afterTurnOnHost, dispatchHead, entries, graceEnded, offline, streaming])

  // Leaving the conversation: what the device still holds goes back onto its draft.
  useEffect(
    () => () => {
      if (graceTimerRef.current) clearTimeout(graceTimerRef.current)
      const unsent = entriesRef.current.filter(deviceHolds)
      if (unsent.length > 0) returnStable(unsent, "closed")
    },
    [deviceHolds, returnStable]
  )

  // A sent message whose row has arrived is no longer waiting. Derived here;
  // the list itself sheds it on its next change.
  const held = entries.filter((entry) => !entry.sent || isShown?.(entry.messageId) !== true)
  return { held, hold, remove, returnAll, sending, inFlightId }
}
