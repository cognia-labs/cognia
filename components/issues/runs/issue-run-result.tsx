"use client"

/**
 * The newest result of an issue, and what became of it (ADR-0288): one that
 * waits for a person, an accepted one with what still keeps the issue open, or
 * work that stopped and can go on. Whichever engine ran it, the person decides
 * in the panel that shows the result, and a board task the run started is
 * settled with it.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { FileCheckIcon } from "lucide-react"
import { toast } from "sonner"
import { loggers } from "@cognia/logging"
import type {
  Issue,
  IssueRun,
  WorkContinuationKind,
} from "@cognia/plugin-contract/types/issues/index"
import { isActiveIssueRunStatus } from "@cognia/plugin-contract/types/issues/index"
import { AttemptEvidence } from "@/components/agent/attempt-evidence"
import { ResultPanel, VerdictLine, type ResultAction } from "@/components/agent/result-panel"
import { RunEvidence } from "@/components/agent-runs/run-evidence"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { useAgentTaskGesture } from "@/hooks/agents/use-agent-task-gesture"
import { useExecutionRunDetail } from "@/hooks/agent-runs/use-execution-run-detail"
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
  refusedContinuation,
} from "@/lib/issues/result-verdict"
import { sessionHref } from "@/lib/issues/run/agent-task-adapter"
import { acceptedIssueWait, continueIssueWork, judgeIssueRunResult } from "@/lib/issues/verdict"
import { IssueRunArtifactLink } from "../deliverables/issue-run-artifact-link"

/** An adapter keeps this much of a result on the run. */
const RUN_SUMMARY_MAX = 500

/** Why the card is there: which run it shows, and what a person can do with it. */
interface ShownRun {
  run: IssueRun
  state: "waits" | "accepted" | "decided" | "unfinished" | "paused"
  actions: readonly ResultAction[]
  /** A start that was to go on from `run` and that its engine did not take. */
  refused?: IssueRun
}

/**
 * The run a person would want to do something about. A result comes before a
 * later run that failed: it still waits for its verdict, or holds its
 * acceptance (ADR-0288 §3).
 */
function shownRun(
  issue: Pick<Issue, "statusCategory" | "acceptedResult">,
  runs: readonly IssueRun[],
  pausedTaskId: string | undefined
): ShownRun | null {
  const active = runs.find((row) => isActiveIssueRunStatus(row.status))
  if (active) {
    // Work that runs now is about to replace the result there is.
    return active.kind === "agent-task" && active.targetId === pausedTaskId
      ? { run: active, state: "paused", actions: ["continue"] }
      : null
  }
  const canceled = issue.statusCategory === "canceled"
  // Somebody finished the issue without judging the run: nothing is asked.
  const finished = canceled || issue.statusCategory === "completed"
  const refused = refusedContinuation(runs)
  const from = refused && runs.find((row) => row.id === refused.continues?.runId)
  if (refused && from && !finished) {
    return { run: from, state: "decided", actions: ["continue"], refused }
  }
  const delivered = deliveredIssueRun(runs)
  if (delivered && !finished && awaitsVerdict(delivered)) {
    return { run: delivered, state: "waits", actions: ["end", "rework", "accept"] }
  }
  if (delivered && holdsAcceptance(issue, runs)) {
    return { run: delivered, state: "accepted", actions: ["reopen"] }
  }
  const latest = latestIssueRun(runs)
  // A decision on an earlier result is history once another run came after it.
  if (latest?.verdict) {
    const next = latest.verdict.outcome === "accepted" ? "reopen" : "continue"
    return { run: latest, state: "decided", actions: canceled ? [] : [next] }
  }
  // One its engine never took has nothing to go on from: it is started again.
  if (latest?.status === "failed" && latest.targetId && !latest.parentRunId && !finished) {
    return { run: latest, state: "unfinished", actions: ["continue"] }
  }
  return null
}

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
  const activeTaskId = runs.find(
    (row) => row.kind === "agent-task" && isActiveIssueRunStatus(row.status)
  )?.targetId
  const pausedTaskId = useClientLiveQuery(
    async () =>
      activeTaskId && (await getAgentTask(activeTaskId))?.status === "paused"
        ? activeTaskId
        : undefined,
    [activeTaskId],
    undefined
  )
  const shown = shownRun(issue, runs, pausedTaskId)
  const accepted = shown?.state === "accepted"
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

  if (!shown) return null
  const { run, state, actions, refused } = shown
  const asks = state === "waits" || state === "paused" || state === "unfinished" || refused

  return (
    <Surface
      radius="control"
      className="flex flex-col gap-1.5 border p-2 text-xs"
      data-testid="issue-run-result"
    >
      {run.verdict ? (
        <VerdictLine verdict={run.verdict} />
      ) : refused ? null : (
        <p>{t(state === "paused" || state === "unfinished" ? state : "waiting")}</p>
      )}
      {refused ? <p>{t("notRestarted")}</p> : null}
      {wait ? (
        <p className="text-muted-foreground" data-testid={`issue-run-result-${wait}`}>
          {t(`wait.${wait}`)}
        </p>
      ) : null}
      <Button
        size="sm"
        variant={asks ? "default" : "outline"}
        className="h-7 w-fit"
        onClick={() => setOpen(true)}
        data-testid="issue-run-result-open"
      >
        <FileCheckIcon className="size-3.5" aria-hidden />
        {t(state === "waits" ? "review" : asks ? "goOn" : "view")}
      </Button>
      <IssueRunResultPanel
        key={run.id}
        title={`${issue.identifier}: ${issue.title}`}
        run={run}
        actions={actions}
        {...(refused ? { refused } : {})}
        open={open}
        onOpenChange={setOpen}
      />
    </Surface>
  )
}

function IssueRunResultPanel({
  title,
  run,
  actions,
  refused,
  open,
  onOpenChange,
}: {
  title: string
  run: IssueRun
  actions: readonly ResultAction[]
  refused?: IssueRun
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useTranslations("resultVerdict")
  const tIssues = useTranslations("issues")
  const { send, remote, hostLabel } = useAgentTaskGesture()
  const taskId = run.kind === "agent-task" ? run.targetId : undefined
  const { executionRunId } = run
  const active = isActiveIssueRunStatus(run.status)
  // Only once it is opened: the attempts carry the whole result.
  const stored = useClientLiveQuery(
    async () => {
      if (!open || !taskId) return null
      const [task, attempts] = await Promise.all([
        getAgentTask(taskId),
        listAgentTaskAttempts(taskId),
      ])
      // Each run of a task that went on has an attempt of its own.
      const own = attempts.find((row) => row.executionRunId === executionRunId)
      return { task, attempt: active ? attempts.at(-1) : (own ?? attempts.at(-1)) }
    },
    [open, taskId, executionRunId, active],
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

  /** Go on from this run, or try again what a refused start was to do. */
  const continuation = (action: ResultAction): WorkContinuationKind =>
    refused?.continues?.kind ?? (action === "rework" || action === "reopen" ? action : "continue")

  /** Whether the task's own door did it: on the Host, or for a run that is still active. */
  const sendGesture = async (action: ResultAction, reason: { reason?: string }) => {
    if (!task || !attempt) {
      toast.error(t("refused.not-found"))
      return false
    }
    if (action === "accept" || action === "end") {
      const judged = await send(task, {
        kind: "judge",
        attemptId: attempt.id,
        outcome: action === "accept" ? "accepted" : "ended",
        ...reason,
      })
      return judged.ok
    }
    const decided = refused?.continues?.reason
    const next = await send(task, {
      kind: "continue",
      as: continuation(action),
      attemptId: attempt.id,
      ...(decided ? { reason: decided } : {}),
      ...reason,
    })
    return next.ok
  }

  const goOn = async (action: ResultAction, reason: { reason?: string }) => {
    // While its run is still active the next attempt is part of that run.
    if (active) return sendGesture(action, reason)
    const next = await continueIssueWork({
      runId: (refused ?? run).id,
      kind: continuation(action),
      by: { kind: "human" },
      ...(attempt ? { attemptId: attempt.id } : {}),
      ...reason,
    })
    if (!next.ok) {
      toast.error(
        next.reason === "issue-refused"
          ? tIssues(`run.refusal.${next.refusal}`, { detail: next.detail ?? "" })
          : t(`refused.${next.reason}`)
      )
      return false
    }
    toast.success(t(next.start === "queued" ? "queued" : "started"))
    return true
  }

  const judge = async (action: ResultAction, reason: { reason?: string }) => {
    const outcome = action === "accept" ? "accepted" : "ended"
    const judged = await judgeIssueRunResult({
      runId: run.id,
      outcome,
      by: { kind: "human" },
      ...reason,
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
  }

  const act = async (action: ResultAction, text?: string) => {
    const reason = text ? { reason: text } : {}
    if (remote) return sendGesture(action, reason)
    try {
      return await (action === "accept" || action === "end"
        ? judge(action, reason)
        : goOn(action, reason))
    } catch (error) {
      loggers.ui.error("[issue-run-result] decision not saved", { runId: run.id, action, error })
      toast.error(t("failed"))
      return false
    }
  }
  const continues = attempt?.continues ?? run.continues
  const here = !remote || taskId !== undefined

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
      {...(continues ? { continues } : {})}
      {...(run.verdict ? { verdict: run.verdict } : {})}
      {...(attempt?.review ? { review: attempt.review } : {})}
      actions={here ? actions : []}
      onAct={act}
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
      {!open ? null : task && attempt?.executionRunId ? (
        <AttemptEvidence
          task={task}
          attempt={{ ...attempt, executionRunId: attempt.executionRunId }}
          {...(remote ? { remoteHostName: hostLabel } : {})}
        />
      ) : run.executionRunId && !taskId ? (
        <EngineRunEvidence runId={run.executionRunId} />
      ) : null}
      {actions.length > 0 && !here ? (
        <p className="text-xs text-muted-foreground">{t("elsewhere")}</p>
      ) : null}
    </ResultPanel>
  )
}

/** What a Squad's or a GitHub loop's run did. */
function EngineRunEvidence({ runId }: { runId: string }) {
  return <RunEvidence runId={runId} state={useExecutionRunDetail(runId)} />
}
