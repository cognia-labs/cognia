"use client"

/**
 * The newest result of an issue, and what became of it (ADR-0288): a
 * result that waits for a person, or an accepted one with what still keeps the
 * issue open. Whichever engine ran it, accepting happens in the panel that
 * shows the result, and a board task the run started is settled with it.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { FileCheckIcon } from "lucide-react"
import { toast } from "sonner"
import { loggers } from "@cognia/logging"
import type {
  Issue,
  IssueRun,
  ResultVerdictOutcome,
} from "@cognia/plugin-contract/types/issues/index"
import { isActiveIssueRunStatus } from "@cognia/plugin-contract/types/issues/index"
import { ResultPanel, VerdictLine } from "@/components/agent/result-panel"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { useAgentTaskGesture } from "@/hooks/agents/use-agent-task-gesture"
import { useClientLiveQuery } from "@/hooks/data"
import { readAttemptResult } from "@/lib/agent-tasks/attempt-result"
import { getAgentTask, listAgentTaskAttempts } from "@/lib/db/agent-tasks"
import {
  ACCEPTED_PULL_REQUEST_OPEN_READ_MS,
  refreshAcceptedPullRequests,
} from "@/lib/issues/accepted-pull-requests"
import {
  awaitsVerdict,
  deliveredIssueRun,
  holdsAcceptance,
  latestIssueRun,
} from "@/lib/issues/result-verdict"
import { sessionHref } from "@/lib/issues/run/agent-task-adapter"
import { acceptedIssueWait, judgeIssueRunResult } from "@/lib/issues/verdict"
import { IssueRunArtifactLink } from "../deliverables/issue-run-artifact-link"

/** An adapter keeps this much of a result on the run. */
const RUN_SUMMARY_MAX = 500

export function IssueRunResult({
  issue,
  runs,
}: {
  issue: Pick<Issue, "id" | "identifier" | "title" | "statusCategory" | "acceptedResult">
  runs: readonly IssueRun[]
}) {
  const t = useTranslations("resultVerdict")
  const { remote } = useAgentTaskGesture()
  const [open, setOpen] = useState(false)
  const run = deliveredIssueRun(runs)
  // Work that runs now is about to replace this result.
  const busy = runs.some((row) => isActiveIssueRunStatus(row.status))
  // Somebody finished the issue without judging the run: nothing is asked.
  const finished = issue.statusCategory === "completed" || issue.statusCategory === "canceled"
  const waits = run !== undefined && !finished && !busy && awaitsVerdict(run)
  const accepted = holdsAcceptance(issue, runs)
  const wait = useClientLiveQuery(
    () => (accepted ? acceptedIssueWait(issue.id) : Promise.resolve(null)),
    [accepted, issue.id],
    null
  )

  // A person looking at the issue is the moment its pull request's state
  // matters, and the background read can be a quarter of an hour away.
  useEffect(() => {
    if (!accepted || remote) return
    void refreshAcceptedPullRequests({
      issueId: issue.id,
      minIntervalMs: ACCEPTED_PULL_REQUEST_OPEN_READ_MS,
    }).catch(() => undefined)
  }, [accepted, issue.id, remote])

  if (!run || busy) return null
  // A decision on an earlier result is history once another run came after it.
  if (!waits && !accepted && !(run.verdict && latestIssueRun(runs)?.id === run.id)) return null

  return (
    <Surface
      radius="control"
      className="flex flex-col gap-1.5 border p-2 text-xs"
      data-testid="issue-run-result"
    >
      {run.verdict ? <VerdictLine verdict={run.verdict} /> : <p>{t("waiting")}</p>}
      {wait ? (
        <p className="text-muted-foreground" data-testid={`issue-run-result-${wait}`}>
          {t(`wait.${wait}`)}
        </p>
      ) : null}
      <Button
        size="sm"
        variant={waits ? "default" : "outline"}
        className="h-7 w-fit"
        onClick={() => setOpen(true)}
        data-testid="issue-run-result-open"
      >
        <FileCheckIcon className="size-3.5" aria-hidden />
        {waits ? t("review") : t("view")}
      </Button>
      <IssueRunResultPanel
        key={run.id}
        title={`${issue.identifier}: ${issue.title}`}
        run={run}
        waits={waits}
        open={open}
        onOpenChange={setOpen}
      />
    </Surface>
  )
}

function IssueRunResultPanel({
  title,
  run,
  waits,
  open,
  onOpenChange,
}: {
  title: string
  run: IssueRun
  waits: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useTranslations("resultVerdict")
  const tIssues = useTranslations("issues")
  const { send, remote } = useAgentTaskGesture()
  const taskId = run.kind === "agent-task" ? run.targetId : undefined
  // Only once it is opened: the attempts carry the whole result.
  const stored = useClientLiveQuery(
    async () => {
      if (!open || !taskId) return null
      const [task, attempts] = await Promise.all([
        getAgentTask(taskId),
        listAgentTaskAttempts(taskId),
      ])
      return { task, attempt: attempts.at(-1) }
    },
    [open, taskId],
    undefined
  )
  const task = stored?.task
  const attempt = stored?.attempt
  const result = readAttemptResult(attempt?.result)
  const text = result.text ?? run.summary
  const conversation = attempt?.sessionId ?? result.sessionId
  // The conversation has a button of its own.
  const artifacts = run.artifacts.filter(
    (artifact) => !conversation || artifact.href !== sessionHref(conversation)
  )
  const shortened = !result.text && (run.summary?.length ?? 0) >= RUN_SUMMARY_MAX

  const judge = async (outcome: ResultVerdictOutcome, reason?: string) => {
    // The Host judges a run through the attempt it is about.
    if (remote) {
      if (!task || !attempt) {
        toast.error(t("refused.not-found"))
        return false
      }
      const sent = await send(task, {
        kind: "judge",
        attemptId: attempt.id,
        outcome,
        ...(reason ? { reason } : {}),
      })
      return sent.ok
    }
    try {
      const judged = await judgeIssueRunResult({
        runId: run.id,
        outcome,
        by: { kind: "human" },
        ...(reason ? { reason } : {}),
      })
      if (!judged.ok) {
        toast.error(t(`refused.${judged.reason}`))
        return false
      }
      const wait = judged.issue?.wait
      toast.success(
        wait === "merge-unknown"
          ? t("checkingPullRequest")
          : wait
            ? t(`wait.${wait}`)
            : t(`judged.${outcome}`)
      )
      return true
    } catch (error) {
      loggers.ui.error("[issue-run-result] verdict not saved", { runId: run.id, error })
      toast.error(t("failed"))
      return false
    }
  }
  const judgeable = waits && (!remote || taskId !== undefined)

  return (
    <ResultPanel
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      subtitle={tIssues(`run.adapter.${run.adapterId}.name`)}
      loading={taskId !== undefined && !stored}
      {...(text ? { text } : {})}
      {...(run.error ? { error: run.error } : {})}
      {...(conversation ? { conversationHref: sessionHref(conversation) } : {})}
      {...(run.verdict ? { verdict: run.verdict } : {})}
      {...(judgeable ? { onJudge: judge } : {})}
    >
      {shortened ? <p className="text-xs text-muted-foreground">{t("excerpt")}</p> : null}
      {artifacts.length > 0 ? (
        <span className="flex flex-wrap gap-2 text-xs">
          {artifacts.map((artifact) => (
            <IssueRunArtifactLink
              key={artifact.href}
              artifact={artifact}
              testId="result-panel-artifact"
            />
          ))}
        </span>
      ) : null}
      {waits && !judgeable ? (
        <p className="text-xs text-muted-foreground">{t("elsewhere")}</p>
      ) : null}
    </ResultPanel>
  )
}
