"use client"

import { useMemo, useState } from "react"
import type { UIMessage } from "ai"
import type { TranscriptTimelineItem } from "@cognia/agent-config-types"

import {
  isExternalTurn,
  isUnsettledQuestion,
  newestTurn,
  timelineHoldOf,
  type TimelineHold,
} from "@/lib/chat/transcript/live-turn-view"

const NOTHING: UIMessage[] = []

/**
 * The rows of the chat store to draw after the Host's timeline: the running
 * turn, and an external agent's turn that has ended until the timeline shows
 * its reply. Without the second part a reply vanished when its turn ended and
 * came back with the next read of the timeline, and a turn that failed or lost
 * the Host was never seen again, because only this page knows what became of it.
 */
export function useTranscriptTail(input: {
  items: readonly TranscriptTimelineItem[]
  /** The timeline has been read, so what it lacks is known. */
  loaded: boolean
  messages: UIMessage[]
  active: boolean
}): UIMessage[] {
  const { items, loaded, messages, active } = input
  const turn = useMemo(() => (messages.length > 0 ? newestTurn(messages) : NOTHING), [messages])
  const turnId = turn.findLast((message) => message.role === "assistant")?.id ?? turn[0]?.id
  const hold = useMemo<TimelineHold>(
    () => (loaded ? timelineHoldOf(items, turn) : "nothing"),
    [items, loaded, turn]
  )

  /** What this view has seen of the turn: that it ran, and the most the timeline had of it. */
  const [seen, setSeen] = useState<{ turnId?: string; ran: boolean; hold: TimelineHold }>({
    ran: false,
    hold: "nothing",
  })
  const before = seen.turnId === turnId ? seen : { ran: false, hold: "nothing" as const }
  const ran = before.ran || active
  const most = hold === "nothing" || before.hold === "reply" ? before.hold : hold
  if (seen.turnId !== turnId || seen.ran !== ran || seen.hold !== most)
    setSeen({ turnId, ran, hold: most })

  if (active) return turn
  // The timeline had it and has it no more: it was deleted, here or elsewhere.
  const deleted = most !== "nothing" && hold === "nothing"
  const shows =
    loaded &&
    most !== "reply" &&
    !deleted &&
    isExternalTurn(turn) &&
    (ran || isUnsettledQuestion(turn[0]))
  return shows ? turn : NOTHING
}
