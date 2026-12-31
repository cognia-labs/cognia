"use client"

import { useId, useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"

import { interruptTitleOf } from "@/components/agent-runs/interrupt-title"
import { runHref } from "@/components/agent-runs/run-evidence"
import {
  ConsentAnswerState,
  ConsentDetails,
  ConsentHoldNotice,
} from "@/components/automation/consent-details"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { useAgentTaskGesture } from "@/hooks/agents/use-agent-task-gesture"
import { useDecisionHold, type DecisionHold } from "@/hooks/ui/use-decision-hold"
import { useHostProfile } from "@/hooks/use-host-profile"
import type { CallTask, CallTasks } from "@/hooks/voice/use-call-tasks"
import { attemptEnding } from "@/lib/agent-tasks/attempt-result"
import { withdrawAgentTaskStart } from "@/lib/agent-tasks/runtime"
import { parkedRequest } from "@/lib/execution/parked-requests"
import { dispatchInterruptApproval } from "@/lib/execution/run-control-dispatch"
import { approvalContent } from "@/lib/voice/live/spoken-approval"
import { stopCallTask } from "@/lib/voice/live/tasks"
import type { LiveVoiceTranslate } from "./live-voice-transparency-bar"

/** Every row has the same buttons, so each is also named after what it is about. */
function useRowNames() {
  const id = useId()
  const titleId = `${id}-title`
  return {
    titleId,
    named: (button: string) => ({
      id: `${id}-${button}`,
      "aria-labelledby": `${id}-${button} ${titleId}`,
    }),
  }
}

function Decision({
  disabled,
  onAnswer,
  named,
  t,
}: {
  disabled: boolean
  onAnswer: (allow: boolean) => void
  named: ReturnType<typeof useRowNames>["named"]
  t: LiveVoiceTranslate
}) {
  return (
    <>
      <Button
        className="h-6 px-2 text-[11px]"
        disabled={disabled}
        onClick={() => onAnswer(true)}
        size="sm"
        type="button"
        {...named("allow")}
      >
        {t("tasks.allow")}
      </Button>
      <Button
        className="h-6 px-2 text-[11px]"
        disabled={disabled}
        onClick={() => onAnswer(false)}
        size="sm"
        type="button"
        variant="outline"
        {...named("deny")}
      >
        {t("tasks.deny")}
      </Button>
    </>
  )
}

/**
 * A step the desktop asks about. The same prompt is on the card in the corner,
 * which the keyboard and a screen reader do not reach while the call's dialog
 * is open.
 */
function StepQuestion({
  step,
  hold: { held, release, cardRef },
  onAnswer,
  t,
}: {
  step: NonNullable<CallTask["step"]>
  hold: DecisionHold<HTMLDivElement>
  onAnswer: CallTasks["answerStep"]
  t: LiveVoiceTranslate
}) {
  const { titleId, named } = useRowNames()
  return (
    <div
      className="space-y-1.5 border-t pt-1.5 outline-none"
      data-testid="live-voice-task-step"
      ref={cardRef}
      tabIndex={-1}
    >
      {held && <ConsentHoldNotice onReview={release} />}
      <p className="font-medium" id={titleId}>
        {t("tasks.asksStep")}
      </p>
      <ConsentDetails place="here" request={step} />
      <ConsentAnswerState answer={step.answer} />
      <div className="flex flex-wrap items-center gap-1">
        <Decision
          disabled={held || step.answer?.state === "sending"}
          named={named}
          onAnswer={(allow) => void onAnswer(step, allow)}
          t={t}
        />
      </div>
    </div>
  )
}

/** What a task asks for, whole, with the click that allows it. */
function Approval({
  row,
  onLeave,
  t,
}: {
  row: ExecutionRunInterrupt
  onLeave?: () => void
  t: LiveVoiceTranslate
}) {
  const tRuns = useTranslations("agentRuns")
  const hostProfile = useHostProfile()
  const [answering, setAnswering] = useState(false)
  const { titleId, named } = useRowNames()
  const request = row.type === "tool_approval" ? parkedRequest(row.id) : undefined
  const content = request && approvalContent(request)

  const answer = async (action: "approve" | "deny") => {
    setAnswering(true)
    try {
      const { accepted, reason } = await dispatchInterruptApproval({
        runId: row.runId,
        interruptId: row.id,
        action,
        surface: "live-voice",
        hostProfile,
      })
      if (!accepted && reason) toast.error(tRuns(`outcome.${reason}`))
    } finally {
      setAnswering(false)
    }
  }

  return (
    <div className="space-y-1.5 border-t pt-1.5" data-testid="live-voice-task-approval">
      <p className="font-medium" id={titleId}>
        {content ? t("tasks.asks", { tool: content.tool }) : interruptTitleOf(row, tRuns)}
      </p>
      {content?.detail && (
        <pre className="max-h-24 overflow-auto rounded bg-muted px-2 py-1 font-mono text-[11px] break-all whitespace-pre-wrap">
          {content.detail}
        </pre>
      )}
      {content?.folder && (
        <p className="break-all text-[11px] text-muted-foreground">
          {t("tasks.inFolder", { folder: content.folder })}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {row.type === "tool_approval" && (
          <Decision
            disabled={answering}
            named={named}
            onAnswer={(allow) => void answer(allow ? "approve" : "deny")}
            t={t}
          />
        )}
        <Button asChild className="h-6 px-2 text-[11px]" size="sm" variant="ghost">
          <Link href={runHref(row.runId)} onClick={onLeave} {...named("run")}>
            {t("tasks.openRun")}
          </Link>
        </Button>
      </div>
    </div>
  )
}

function TaskRow({
  entry: { number, task, approvals, queued, step },
  answerStep,
  onOpen,
  onLeave,
  t,
}: {
  entry: CallTask
  answerStep: CallTasks["answerStep"]
  onOpen: (taskId: string) => void
  onLeave?: () => void
  t: LiveVoiceTranslate
}) {
  const tBoard = useTranslations("agentTaskBoard")
  const { send } = useAgentTaskGesture()
  const [busy, setBusy] = useState(false)
  const { titleId, named } = useRowNames()
  const hold = useDecisionHold(step?.id, step?.answer?.state === "sending" ? step.id : undefined)
  const ending = task.status === "failed" ? attemptEnding(task.lastErrorCode) : undefined
  const status =
    task.pauseRequestedAt !== undefined
      ? tBoard("pauseRequested")
      : queued
        ? tBoard("waitingForSlot")
        : approvals.length || step
          ? t("tasks.needsPermission")
          : ending
            ? tBoard(`attemptError.${ending}`)
            : tBoard(`status.${task.status}`)

  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await operation()
    } catch (error) {
      toast.error(
        tBoard("error", { message: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      setBusy(false)
    }
  }
  const stop = () => {
    const request = stopCallTask({ task, queued })
    return request === "withdraw" ? withdrawAgentTaskStart(task.id) : send(task, request)
  }

  return (
    <Surface
      asChild
      className="space-y-1.5 border px-2.5 py-1.5 text-xs"
      layer="raised"
      radius="control"
    >
      <li data-testid={`live-voice-task-${number}`}>
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium" id={titleId}>
              #{number} {task.title}
            </p>
            <p className="text-[11px] text-muted-foreground" role="status">
              {status}
            </p>
          </div>
          {(queued || (task.status === "in_progress" && task.pauseRequestedAt === undefined)) && (
            <Button
              className="h-6 px-2 text-[11px]"
              disabled={busy}
              onClick={() => void run(stop)}
              size="sm"
              type="button"
              variant="outline"
              {...named("stop")}
            >
              {t("tasks.stop")}
            </Button>
          )}
          {task.status === "pending" && !queued && (
            <Button
              className="h-6 px-2 text-[11px]"
              disabled={busy}
              onClick={() => void run(() => send(task, { kind: "start" }))}
              size="sm"
              type="button"
              {...named("start")}
            >
              {tBoard("start")}
            </Button>
          )}
          {task.latestAttemptNo > 0 && (
            <Button
              className="h-6 px-2 text-[11px]"
              onClick={() => onOpen(task.id)}
              size="sm"
              type="button"
              variant="ghost"
              {...named("open")}
            >
              {t("tasks.open")}
            </Button>
          )}
        </div>
        {task.resultPreview && (task.status === "review" || task.status === "completed") && (
          <p className="line-clamp-2 break-words text-muted-foreground">{task.resultPreview}</p>
        )}
        {step && <StepQuestion hold={hold} onAnswer={answerStep} step={step} t={t} />}
        {approvals.map((row) => (
          <Approval key={row.id} onLeave={onLeave} row={row} t={t} />
        ))}
      </li>
    </Surface>
  )
}

export interface LiveVoiceTaskListProps extends Pick<CallTasks, "tasks" | "unread" | "answerStep"> {
  onOpen: (taskId: string) => void
  /** The person goes to another page from here. */
  onLeave?: () => void
  t: LiveVoiceTranslate
}

/** The work a call handed over, with what it asks for (ADR-0290 §2, §6). */
export function LiveVoiceTaskList({
  tasks,
  unread,
  answerStep,
  onOpen,
  onLeave,
  t,
}: LiveVoiceTaskListProps) {
  if (unread) {
    return (
      <p className="text-xs text-muted-foreground" role="status">
        {t("tasks.unread")}
      </p>
    )
  }
  return (
    <ul aria-label={t("tasks.title")} className="space-y-1.5" data-testid="live-voice-tasks">
      {tasks.map((entry) => (
        <TaskRow
          answerStep={answerStep}
          entry={entry}
          key={entry.task.id}
          onLeave={onLeave}
          onOpen={onOpen}
          t={t}
        />
      ))}
    </ul>
  )
}
