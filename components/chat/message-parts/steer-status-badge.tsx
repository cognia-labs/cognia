"use client"

/**
 * Delivery state of a follow-up the user typed while a turn was still running
 * ("steer"), rendered under its own bubble.
 *
 * The bubble is where a single follow-up is read, rewritten, or dropped. What
 * it cannot show is the queue as a whole: bubbles sit in ARRIVAL order in the
 * transcript, while the queue drains top-to-bottom, one turn per entry, and is
 * reorderable in the run panel — hence the position marker while more than one
 * is pending. A message queued on purpose reads "Next turn"; a steer the
 * running turn could not take reads "Not steered · next turn" with the reason. The panel's queue section is the list view of the same entries.
 *
 * Nothing renders once the message is `applied` — at that point it is an
 * ordinary part of the conversation and a permanent badge would just be noise
 * on every historical follow-up. The badge leaving IS the "it landed" signal,
 * which is why it exits through `AnimatePresence` rather than disappearing.
 *
 * Motion is opacity/scale only. These bubbles live inside the virtualized
 * message list (`message-list.tsx`), where a height change mid-animation feeds
 * the per-row `ResizeObserver` back into the virtualizer and jitters the
 * scroll position.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { AnimatePresence, motion } from "motion/react"
import type { UIMessage } from "ai"
import { CheckIcon, ClockIcon, PencilIcon, TriangleAlertIcon, Undo2Icon, XIcon } from "lucide-react"

import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import { mobileTransition, useReducedMotionTransition } from "@/lib/ui/motion"
import { HOVER_REVEAL_CONTROL_BASE_CLASS } from "@/lib/ui/hover-reveal"
import {
  isHeldSteer,
  resolveSteerDisplayState,
  steerMetaOf,
  stripSteerPrefix,
} from "@/lib/chat/steer"
import {
  commitPendingSteerEdit,
  discardPendingSteer,
  putBackPendingSteers,
} from "@/lib/chat/steer-runtime"
import { useSessionStatus, useSessionSteerQueue } from "@/stores/chat"
import { isChatTurnQueued } from "@/lib/execution/chat-lease"
import { extractPlainText } from "@/lib/inbox/extract-plain-text"
import { stripPromptPreambleFromParts } from "@/lib/chat/prompt-preamble"

export function SteerStatusBadge({
  message,
  sessionId,
}: {
  message: UIMessage
  sessionId: string | null
}) {
  const t = useTranslations("chat.steer")
  const status = useSessionStatus(sessionId)
  const steerQueue = useSessionSteerQueue(sessionId)
  const transition = useReducedMotionTransition(mobileTransition("fast"))
  const [draft, setDraft] = useState<string | null>(null)

  const meta = steerMetaOf(message.metadata)
  if (!meta || !sessionId) return null

  // Position in the SEND order, which the run panel lets the user rearrange —
  // so it is not necessarily this bubble's position in the transcript. Shown
  // only once there is a second entry to be ahead of or behind.
  const queueIndex = steerQueue.findIndex((entry) => entry.id === meta.entryId)
  const state = resolveSteerDisplayState(meta, {
    // A turn still waiting for its working tree is busy too: follow-ups typed
    // behind it are queued for it, not stranded.
    sessionBusy:
      status === "streaming" || status === "awaiting_approval" || isChatTurnQueued(sessionId),
    stillQueued: queueIndex >= 0,
  })
  // Delivered and folded into the conversation — nothing left to say.
  if (state === "applied") return null

  const pending = state === "queued"
  // A run holds it (a Squad teammate's next dispatch takes it), not this
  // session's queue: there is no local entry to rewrite or drop.
  const editable = pending && !isHeldSteer(meta)

  const commitEdit = () => {
    const next = draft ?? ""
    setDraft(null)
    commitPendingSteerEdit(sessionId, meta.entryId, next)
  }

  if (draft !== null) {
    return (
      <div className="mt-1 flex w-full justify-end">
        {/* Textarea, not Input: a follow-up is often several lines (a pasted
            path list, a snippet), and collapsing it into one line on edit
            silently rewrote what the model was about to receive. Enter still
            commits — Shift+Enter is the newline. */}
        <Textarea
          autoFocus
          rows={1}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitEdit}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault()
              commitEdit()
            } else if (e.key === "Escape") {
              e.preventDefault()
              setDraft(null)
            }
          }}
          aria-label={t("ariaEdit")}
          className="max-w-[min(82%,42rem)] min-h-8 resize-none py-1 text-[12px]"
          data-testid="steer-edit-input"
        />
      </div>
    )
  }

  const tone =
    state === "failed"
      ? "text-destructive"
      : state === "accepted"
        ? "text-success-ink"
        : "text-muted-foreground"
  const Icon = state === "failed" ? TriangleAlertIcon : state === "accepted" ? CheckIcon : ClockIcon

  return (
    <AnimatePresence initial={false}>
      <motion.div
        key={state}
        initial={{ opacity: 0, scale: 0.92 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.92 }}
        transition={transition}
        className={cn("group/steer mt-1 flex items-center justify-end gap-1 text-[11px]", tone)}
        data-testid="steer-status-badge"
        data-state={state}
      >
        <Icon className="size-3 shrink-0" aria-hidden />
        <span
          title={
            state === "failed"
              ? (meta.reason ?? t("failedHint"))
              : pending && !editable
                ? t("heldHint")
                : pending && meta.fallback
                  ? t(`fallback.${meta.fallback}`)
                  : pending && meta.intent === "queue"
                    ? t("nextHint")
                    : t(`${state}Hint`)
          }
          data-testid="steer-status-label"
        >
          {/* A queued message is the person's next turn; a steer the running
              turn could not take says so, since it now runs on its own. */}
          {pending && editable && meta.fallback
            ? t("fallbackLabel")
            : pending && editable && meta.intent === "queue"
              ? t("next")
              : t(state)}
        </span>
        {pending && steerQueue.length > 1 && queueIndex >= 0 && (
          <span
            className="tabular-nums text-muted-foreground/80"
            title={t("positionHint")}
            data-testid="steer-queue-position"
          >
            {t("position", { index: queueIndex + 1, total: steerQueue.length })}
          </span>
        )}

        {editable && (
          <>
            <button
              type="button"
              onClick={() =>
                setDraft(
                  stripSteerPrefix(extractPlainText(stripPromptPreambleFromParts(message.parts)))
                )
              }
              aria-label={t("ariaEdit")}
              className={cn(
                HOVER_REVEAL_CONTROL_BASE_CLASS,
                "hover:text-foreground group-hover/steer:opacity-100"
              )}
            >
              <PencilIcon className="size-3" aria-hidden />
            </button>
            <button
              type="button"
              onClick={() => discardPendingSteer(sessionId, meta.entryId)}
              aria-label={t("ariaRemove")}
              className={cn(
                HOVER_REVEAL_CONTROL_BASE_CLASS,
                "hover:text-foreground group-hover/steer:opacity-100"
              )}
            >
              <XIcon className="size-3" aria-hidden />
            </button>
          </>
        )}

        {state === "failed" && (
          <>
            {/* Put it back in the composer rather than re-sending silently: the
                run this was meant to steer is over, so the user should decide
                whether it still applies before it costs another turn. All of
                it goes back — files, citations, reply, context — rebuilt from
                the persisted bubble, so this works after a reload too. */}
            <button
              type="button"
              onClick={() => {
                const entry = steerQueue.find((queued) => queued.id === meta.entryId)
                void putBackPendingSteers(sessionId, [meta.entryId], entry ? [entry] : [])
              }}
              aria-label={t("ariaPutBack")}
              className="flex items-center gap-0.5 underline-offset-2 hover:underline"
              data-testid="steer-put-back"
            >
              <Undo2Icon className="size-3" aria-hidden />
              {t("putBack")}
            </button>
            <button
              type="button"
              onClick={() => discardPendingSteer(sessionId, meta.entryId)}
              aria-label={t("ariaRemove")}
              className="underline-offset-2 hover:underline"
            >
              {t("discard")}
            </button>
          </>
        )}
      </motion.div>
    </AnimatePresence>
  )
}
