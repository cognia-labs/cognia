"use client"

/**
 * What Stop does with the follow-ups that were still waiting, for a direct
 * conversation (`useAgentChat`) and a team room (`useTeamChat`) alike.
 *
 * They go back to the composer as one draft, because the person is taking
 * over. With two or more, that draft is no longer what they queued: each was
 * to be its own turn. So the notice also offers to send them in order.
 */

import { toast } from "sonner"
import type { useTranslations } from "next-intl"

import { SEND_IN_ORDER_OFFER_MS } from "@/lib/chat/follow-up-intent"
import { putBackPendingSteers, sessionStatusOf } from "@/lib/chat/steer-runtime"
import { isChatTurnQueued } from "@/lib/execution/chat-lease"
import { sessionStopPending } from "@/lib/execution/session-turn-lock"
import type { SteerEntry } from "@/stores/chat"
import { loggers } from "@cognia/logging"

const chatLog = loggers.chat

export interface StopPutBackInput {
  sessionId: string
  /** The queue as Stop found it, in send order. */
  queued: readonly SteerEntry[]
  tSteer: ReturnType<typeof useTranslations<"chat.steer">>
  /** Settles once Stop is done with the turn it ended. */
  stopped: Promise<unknown>
  /**
   * Start the first queued follow-up now; each later one starts when the turn
   * before it ends. Omitted where the queue may not be replayed, and when the
   * draft also took in other messages, which this offer could not send.
   */
  sendQueued?: (sessionId: string) => void
}

/** Put the queue back into the composer, say so, and offer to send it in order instead. */
export async function putBackOnStop({
  sessionId,
  queued,
  tSteer,
  stopped,
  sendQueued,
}: StopPutBackInput): Promise<void> {
  if (queued.length === 0) return
  const { count, requeue } = await putBackPendingSteers(
    sessionId,
    queued.map((entry) => entry.id),
    queued
  )
  if (count === 0) return
  const notice = tSteer("restoredOnStop", { count })
  if (count < 2 || !requeue || !sendQueued) {
    toast.info(notice)
    return
  }

  const sendInOrder = async () => {
    // A turn sent while the stopped one is still ending would be refused.
    await stopped.catch(() => undefined)
    if (sessionStopPending(sessionId)) {
      toast.warning(tSteer("sendInOrderStopping"))
      return
    }
    if (!(await requeue())) {
      toast.info(tSteer("sendInOrderChanged"))
      return
    }
    // A turn that started meanwhile takes the queue itself when it ends.
    const status = sessionStatusOf(sessionId)
    if (status === "streaming" || status === "awaiting_approval" || isChatTurnQueued(sessionId)) {
      return
    }
    sendQueued(sessionId)
  }
  toast.info(notice, {
    duration: SEND_IN_ORDER_OFFER_MS,
    action: {
      label: tSteer("sendInOrder"),
      onClick: () =>
        void sendInOrder().catch((error) => chatLog.error("send in order failed", error)),
    },
  })
}
