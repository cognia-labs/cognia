"use client"

/**
 * The conversation's pull request, at the end of its transcript (ADR-0268
 * P2): its CI and review state, the actions that state allows
 * ({@link ThreadPrActions}), and feedback the PR watch holds for the person
 * (a failing check's output, a reviewer's comments, a conflict), handed to the
 * agent in one click as the person's own message, which the composer's
 * routing queues or steers like one typed there. Renders nothing for a
 * conversation without a pull request.
 *
 * Opening the conversation also has the watch follow its pull request, so one
 * opened a moment ago is read without waiting for a restart.
 */

import { useEffect, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { GitPullRequestIcon, SendIcon, XIcon } from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { getSession } from "@/lib/db/sessions"
import { getSessionPrObservation, setSessionPrFeedback } from "@/lib/db/session-pr-observations"
import type { ModuleSlotProps } from "@/lib/modules/manifest-types"
import { getThreadPrWatch } from "@/lib/project-coordinator/pr-watch"
import { sendThreadInstruction, ThreadPrActions } from "./thread-pr-actions"

export default function ThreadPrCard({ context }: ModuleSlotProps) {
  const sessionId = typeof context?.sessionId === "string" ? context.sessionId : null
  const t = useTranslations("projectCoordinator.pr")
  const [busy, setBusy] = useState(false)
  const thread = useLiveQuery(() => (sessionId ? getSession(sessionId) : undefined), [sessionId])
  const observation = useLiveQuery(
    () => (sessionId ? getSessionPrObservation(sessionId) : undefined),
    [sessionId]
  )
  const pullRequest = thread?.pullRequest
  const followed = Boolean(pullRequest) && thread?.projectRole !== "thread"
  const followKey = pullRequest ? `${pullRequest.repo}#${pullRequest.branch}` : null
  useEffect(() => {
    if (!thread || !followed) return
    void getThreadPrWatch()
      .track(thread)
      .catch(() => undefined)
    // Keyed by the pull request, not the row: a new message must not re-track.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread?.id, followKey, followed])

  if (!thread || !pullRequest || !sessionId) return null
  const feedback = observation?.pendingFeedback
  const title = pullRequest.number
    ? t("card.title", { number: pullRequest.number })
    : t("card.titleUnnumbered")

  const handOff = async () => {
    if (!feedback || busy) return
    setBusy(true)
    try {
      if (await sendThreadInstruction(thread, feedback.message)) {
        await setSessionPrFeedback(sessionId, null)
      } else {
        toast.error(t("sendFailed"))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <Surface
      className="flex w-full flex-col gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs"
      data-testid="thread-pr-card"
    >
      <div className="flex min-w-0 items-center gap-2">
        <GitPullRequestIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        {pullRequest.url ? (
          <a
            href={pullRequest.url}
            target="_blank"
            rel="noreferrer"
            className="truncate font-medium hover:underline"
            data-testid="thread-pr-card-link"
          >
            {title}
          </a>
        ) : (
          <span className="truncate font-medium">{title}</span>
        )}
        <span className="ms-auto" />
        <ThreadPrActions
          thread={thread}
          pr={observation?.derivedStatus}
          hideInstructions={Boolean(feedback)}
        />
      </div>
      {feedback ? (
        <div className="flex flex-col gap-1.5 border-t pt-2" data-testid="thread-pr-feedback">
          <span className="font-medium">{t(`card.feedback.${feedback.category}`)}</span>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background/60 p-2 font-mono text-[11px] text-muted-foreground">
            {feedback.message}
          </pre>
          <div className="flex items-center gap-1">
            <Button
              size="xs"
              disabled={busy}
              onClick={() => void handOff()}
              data-testid="thread-pr-feedback-send"
            >
              <SendIcon aria-hidden className="size-3" />
              {t("card.handOff")}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => void setSessionPrFeedback(sessionId, null)}
              data-testid="thread-pr-feedback-dismiss"
            >
              <XIcon aria-hidden className="size-3" />
              {t("card.dismiss")}
            </Button>
          </div>
        </div>
      ) : null}
    </Surface>
  )
}
