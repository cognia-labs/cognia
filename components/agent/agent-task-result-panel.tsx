"use client"

/**
 * The result of one attempt at a board task. The panel stays on the attempt it
 * opened with: when a newer one arrives it says so instead of swapping the
 * text under a person who is about to decide.
 */

import { useState } from "react"
import Link from "next/link"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import type { AgentTaskGestureControls } from "@/hooks/agents/use-agent-task-gesture"
import { attemptEnding, readAttemptResult } from "@/lib/agent-tasks/attempt-result"
import { listAgentTaskAttempts } from "@/lib/db/agent-tasks"
import { sessionHref } from "@/lib/issues/run/agent-task-adapter"
import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"
import { AgentTaskNotes } from "./agent-task-notes"
import { AttemptEvidence } from "./attempt-evidence"
import { ResultPanel, type ResultAction } from "./result-panel"

/** What a person can do with the latest attempt of a task. */
function actionsFor(task: AgentTask, attempt: AgentTaskAttempt): readonly ResultAction[] {
  switch (task.status) {
    case "review":
      return attempt.status === "review" ? ["end", "rework", "accept"] : []
    case "paused":
    case "failed":
      return ["continue"]
    case "completed":
      // Work under a delivery is opened again with that delivery (ADR-0288 §5).
      return task.parentRunId ? [] : ["reopen"]
    default:
      return []
  }
}

export interface AgentTaskResultPanelProps {
  task: AgentTask
  /** The attempt to show. Default: the latest. */
  attemptId?: string
  open: boolean
  onOpenChange: (open: boolean) => void
  send: AgentTaskGestureControls["send"]
  /** The computer that keeps the tasks, when this device is not it. */
  remoteHostName?: string
  returnFocus?: () => HTMLElement | null
}

export function AgentTaskResultPanel({
  task,
  attemptId,
  open,
  onOpenChange,
  send,
  remoteHostName,
  returnFocus,
}: AgentTaskResultPanelProps) {
  const t = useTranslations("agentTaskBoard")
  const tVerdict = useTranslations("resultVerdict")
  const attempts = useLiveQuery(() => listAgentTaskAttempts(task.id), [task.id])
  const [shownId, setShownId] = useState(attemptId)
  const latest = attempts?.at(-1)
  if (!shownId && latest) setShownId(latest.id)
  const attempt = attempts?.find((row) => row.id === shownId) ?? latest
  const superseded = Boolean(attempt && latest && latest.id !== attempt.id)
  const actions = attempt && !superseded ? actionsFor(task, attempt) : []
  const result = readAttemptResult(attempt?.result)
  const conversation = attempt?.sessionId ?? result.sessionId

  const failed =
    (attempt?.status === "failed" || attempt?.status === "interrupted") && !attempt.verdict
  const ending = attemptEnding(attempt?.errorCode)
  const failure = !failed
    ? {}
    : ending
      ? {
          error: t(`attemptError.${ending}`),
          ...(attempt.errorMessage ? { errorDetail: attempt.errorMessage } : {}),
        }
      : { error: attempt.errorMessage ?? t("attemptFailed") }

  const act = async (action: ResultAction, text?: string) => {
    if (!attempt) return false
    const reason = text ? { reason: text } : {}
    if (action !== "accept" && action !== "end") {
      const next = await send(task, {
        kind: "continue",
        as: action,
        attemptId: attempt.id,
        ...reason,
      })
      // The gesture itself says when it waits, or that another computer did it.
      if (next.ok && next.start === "running" && !next.remote) toast.success(tVerdict("started"))
      return next.ok
    }
    const outcome = action === "accept" ? "accepted" : "ended"
    const answer = await send(task, {
      kind: "judge",
      attemptId: attempt.id,
      outcome,
      ...reason,
    })
    if (answer.ok && !answer.remote) {
      const wait = answer.issue?.wait
      toast.success(
        wait === "merge-unknown"
          ? tVerdict("checkingPullRequest")
          : wait
            ? tVerdict(`wait.${wait}`)
            : tVerdict(`judged.${outcome}`)
      )
    }
    return answer.ok
  }

  return (
    <ResultPanel
      open={open}
      onOpenChange={onOpenChange}
      title={task.title}
      {...(attempt
        ? {
            subtitle: t("attempt", {
              number: attempt.attemptNo,
              status: t(`attemptStatus.${attempt.status}`),
            }),
          }
        : {})}
      loading={!attempts}
      running={attempt?.status === "running" || attempt?.status === "queued"}
      {...(result.text ? { text: result.text } : {})}
      {...failure}
      {...(conversation ? { conversationHref: sessionHref(conversation) } : {})}
      {...(attempt?.continues ? { continues: attempt.continues } : {})}
      {...(attempt?.verdict ? { verdict: attempt.verdict } : {})}
      {...(attempt?.review ? { review: attempt.review } : {})}
      actions={actions}
      onAct={act}
      {...(returnFocus ? { returnFocus } : {})}
      notice={
        superseded && latest ? (
          <Surface
            radius="control"
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 border p-2 text-sm"
            data-testid="result-panel-superseded"
          >
            {t("supersededResult", { number: latest.attemptNo })}
            <Button size="sm" variant="outline" onClick={() => setShownId(latest.id)}>
              {t("showLatest")}
            </Button>
          </Surface>
        ) : null
      }
    >
      {attempt?.executionRunId ? (
        <AttemptEvidence
          key={attempt.id}
          task={task}
          attempt={{ ...attempt, executionRunId: attempt.executionRunId }}
          {...(remoteHostName ? { remoteHostName } : {})}
        />
      ) : null}
      {task.dispatchedBy ? (
        <p className="text-xs">
          <Link
            href={sessionHref(task.dispatchedBy.sessionId)}
            className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            {t(task.dispatchedBy.callId ? "startedInCall" : "startedInChat")}
          </Link>
        </p>
      ) : null}
      <section className="space-y-2 border-t pt-3">
        <h3 className="text-xs font-medium text-muted-foreground">{t("notes")}</h3>
        <AgentTaskNotes task={task} send={send} />
      </section>
    </ResultPanel>
  )
}
