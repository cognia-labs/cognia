"use client"

/**
 * The result of one attempt at a board task. The panel stays on the attempt it
 * opened with: when a newer one arrives it says so instead of swapping the
 * text under a person who is about to decide.
 */

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type { ResultVerdictOutcome } from "@cognia/plugin-contract/types/issues/index"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import type { AgentTaskGestureControls } from "@/hooks/agents/use-agent-task-gesture"
import { readAttemptResult } from "@/lib/agent-tasks/attempt-result"
import { listAgentTaskAttempts } from "@/lib/db/agent-tasks"
import { sessionHref } from "@/lib/issues/run/agent-task-adapter"
import type { AgentTask } from "@/types/agent/agent-task"
import { AgentTaskNotes } from "./agent-task-notes"
import { ResultPanel } from "./result-panel"

export interface AgentTaskResultPanelProps {
  task: AgentTask
  /** The attempt to show. Default: the latest. */
  attemptId?: string
  open: boolean
  onOpenChange: (open: boolean) => void
  send: AgentTaskGestureControls["send"]
  returnFocus?: () => HTMLElement | null
}

export function AgentTaskResultPanel({
  task,
  attemptId,
  open,
  onOpenChange,
  send,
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
  const waits = !superseded && task.status === "review" && attempt?.status === "review"
  const result = readAttemptResult(attempt?.result)
  const conversation = attempt?.sessionId ?? result.sessionId

  const judge = async (outcome: ResultVerdictOutcome, reason?: string) => {
    if (!attempt) return false
    const answer = await send(task, {
      kind: "judge",
      attemptId: attempt.id,
      outcome,
      ...(reason ? { reason } : {}),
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
      {...(result.text ? { text: result.text } : {})}
      {...(attempt?.status === "failed" && !attempt.verdict
        ? { error: attempt.errorMessage ?? t("attemptFailed") }
        : {})}
      {...(conversation ? { conversationHref: sessionHref(conversation) } : {})}
      {...(attempt?.verdict ? { verdict: attempt.verdict } : {})}
      {...(waits ? { onJudge: judge } : {})}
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
      <section className="space-y-2 border-t pt-3">
        <h3 className="text-xs font-medium text-muted-foreground">{t("notes")}</h3>
        <AgentTaskNotes task={task} send={send} />
      </section>
    </ResultPanel>
  )
}
