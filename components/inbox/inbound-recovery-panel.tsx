"use client"

/**
 * Durable inbound jobs for this conversation that stalled mid-flight and need
 * an operator decision.
 *
 * Presentation only — `useInboundRecoveryJobs` owns the query and
 * `InboxNoticeArea` decides whether to mount it.
 */

import { useRef, useState, type ReactElement } from "react"
import { useTranslations } from "next-intl"
import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { Button } from "@/components/ui/button"
import {
  dismissConnectorInboundJobRecovery,
  readInboundRecoveryEffects,
  retryConnectorInboundJobFromStart,
  type InboundRecoveryEffects,
} from "@/lib/db/connector-inbound-jobs"
import { resumeCrashedAgentRun } from "@/lib/ai/agent/recovery/reconcile-crashed-runs"
import { getBus } from "@/lib/connectors/bus"
import { toast } from "sonner"
import { useInboundRecoveryText } from "./use-inbound-recovery-text"
import type { InboxWriteRoute } from "@/lib/connectors/inbox-writes/route"
import { useInboxWriteRoute } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import {
  lostReceiver,
  resolveRemoteRecovery,
  type InboundRecoveryJob,
  type InboundRecoveryOutcome,
} from "@/lib/connectors/inbound-recovery"
import { NoticeItem } from "./notices/notice-item"

export interface InboundRecoveryNoticeProps {
  jobs: InboundRecoveryJob[]
}

/** Decide on a job this device's own runtime keeps. */
async function resolveLocalRecovery(
  job: InboundRecoveryJob,
  action: "continue" | "retry"
): Promise<InboundRecoveryOutcome> {
  if (action === "continue") {
    const outcome = await resumeCrashedAgentRun(job.executionRunId ?? "")
    if (!outcome.resumed) return { changed: false, reason: outcome.reason }
  } else if (!(await retryConnectorInboundJobFromStart(job.id, { confirmed: true }))) {
    return { changed: false, reason: "inbound-job-not-recoverable" }
  }
  await getBus().resumeInboundJob(job.id)
  return { changed: true }
}

/**
 * Give up on a stopped message, the same way from the conversation notice and
 * from Needs me: say what ends with it, ask, then report what really happened.
 * `whileWorking` runs the decision itself, so the caller can show it as busy.
 */
export function useAbandonRecovery(route: InboxWriteRoute): {
  abandon: (
    job: InboundRecoveryJob,
    whileWorking: (work: () => Promise<void>) => Promise<void>
  ) => Promise<void>
  dialog: ReactElement
} {
  const t = useTranslations("inbox.inboundRecovery")
  const reasonText = useInboundRecoveryText()
  const { confirm, dialog } = useConfirmDialog()
  // Reading the effects takes a moment, in which a second click would queue a
  // second question about the same message.
  const asking = useRef(false)

  const ask = async (job: InboundRecoveryJob): Promise<boolean> => {
    let effects: InboundRecoveryEffects | undefined
    if (route !== "remote") {
      effects = await readInboundRecoveryEffects(job.id, job.updatedAt)
      if (!effects) {
        toast.info(reasonText.refused("inbound-job-not-recoverable"))
        return false
      }
    }
    // The Host sends no runs' approvals here, only that the message has a run.
    const consequences = effects
      ? [
          effects.run && t("abandonEndsRun", { title: effects.run.title }),
          effects.pendingApprovals > 0 &&
            t("abandonEndsApprovals", { count: effects.pendingApprovals }),
          effects.delegation && t("abandonDelegationWaits", { title: effects.delegation.title }),
        ].filter((line) => typeof line === "string")
      : job.executionRunId
        ? [t("abandonEndsOnHost")]
        : []
    return confirm({
      title: t("abandonConfirmTitle"),
      description: t("abandonWarning"),
      details: (
        <div className="space-y-2">
          <p className="text-muted-foreground break-words">{reasonText.describe(job)}</p>
          {consequences.length > 0 ? (
            <ul className="list-disc space-y-1 pl-4 break-words">
              {consequences.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ),
      confirmLabel: t("abandon"),
      destructive: true,
      testid: "inbound-recovery-abandon-confirm",
    })
  }

  const decide = async (job: InboundRecoveryJob): Promise<void> => {
    try {
      const outcome =
        route === "remote"
          ? await resolveRemoteRecovery(job, "dismiss")
          : {
              changed: await dismissConnectorInboundJobRecovery(job.id, {
                expectedUpdatedAt: job.updatedAt,
              }),
            }
      if (outcome.changed) toast.success(t("abandonDone"))
      else toast.info(reasonText.refused("inbound-job-not-recoverable"))
    } catch {
      // Here the failed transaction ended nothing; a Host may have acted and lost the answer.
      toast.error(t(route === "remote" ? "abandonUnconfirmed" : "abandonFailed"))
    }
  }

  return {
    dialog,
    abandon: async (job, whileWorking) => {
      if (asking.current) return
      asking.current = true
      let confirmed = false
      try {
        confirmed = await ask(job)
      } catch {
        toast.error(t("abandonFailed"))
      } finally {
        asking.current = false
      }
      if (confirmed) await whileWorking(() => decide(job))
    },
  }
}

export function InboundRecoveryNotice({ jobs }: InboundRecoveryNoticeProps) {
  const t = useTranslations("inbox.inboundRecovery")
  const route = useInboxWriteRoute()
  const resultText = useTranslations("inbox.needsMe")
  const reasonText = useInboundRecoveryText()
  const [workingId, setWorkingId] = useState<string>()
  // Kept beside the message rather than only in a toast: it says what the
  // other two buttons are for.
  const [refusals, setRefusals] = useState<Record<string, string | undefined>>({})
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const { abandon, dialog: abandonDialog } = useAbandonRecovery(route)

  if (jobs.length === 0) return null

  const resolve = async (job: InboundRecoveryJob, action: "continue" | "retry"): Promise<void> => {
    const { id } = job
    if (action === "retry") {
      const lost = lostReceiver(job)
      const confirmed = await confirm({
        title: t(lost ? "sendHereConfirmTitle" : "retryConfirmTitle"),
        description: t(lost ? "sendHereWarning" : "retryWarning"),
        details: <p className="text-muted-foreground break-words">{reasonText.describe(job)}</p>,
        confirmLabel: t(lost ? "sendHere" : "retryConfirmAction"),
        destructive: !lost,
        testid: "inbound-recovery-retry-confirm",
      })
      if (!confirmed) return
    }
    setWorkingId(id)
    setRefusals((current) => ({ ...current, [id]: undefined }))
    try {
      const outcome =
        route === "remote"
          ? await resolveRemoteRecovery(job, action)
          : await resolveLocalRecovery(job, action)
      if (outcome.changed) return
      // A message that moved on leaves the list, and its row with it.
      if (action !== "continue" || outcome.reason === "inbound-job-not-recoverable") {
        toast.info(reasonText.refused(outcome.reason ?? "inbound-job-not-recoverable"))
      } else {
        const refusal = reasonText.refused(outcome.reason)
        setRefusals((current) => ({ ...current, [id]: refusal }))
      }
    } catch {
      toast.error(resultText("actionFailed"))
    } finally {
      setWorkingId(undefined)
    }
  }

  const refusalId = (job: InboundRecoveryJob) => `inbound-recovery-refusal-${job.id}`
  const refusalOf = (job: InboundRecoveryJob) =>
    job.executionRunId || lostReceiver(job)
      ? refusals[job.id]
      : reasonText.refused("missing-run-id")

  return (
    <NoticeItem severity="warning" title={t("title")} data-testid="inbound-recovery-panel">
      <p className="mt-0.5 text-muted-foreground">{t("description")}</p>
      <div className="mt-1 space-y-1">
        {jobs.map((job) => (
          <div key={job.id} className="flex flex-wrap items-center gap-2">
            <span
              className={
                lostReceiver(job) ? "min-w-0 flex-1 break-words" : "min-w-0 flex-1 truncate"
              }
            >
              {reasonText.describe(job)}
            </span>
            {lostReceiver(job) ? null : (
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[11px]"
                disabled={route === "unavailable" || workingId === job.id || !job.executionRunId}
                aria-describedby={refusalOf(job) ? refusalId(job) : undefined}
                onClick={() => void resolve(job, "continue")}
              >
                {t("continueSafely")}
              </Button>
            )}
            <Button
              size="sm"
              variant={lostReceiver(job) ? "outline" : "destructive"}
              className="h-6 px-2 text-[11px]"
              disabled={route === "unavailable" || workingId === job.id}
              onClick={() => void resolve(job, "retry")}
            >
              {t(lostReceiver(job) ? "sendHere" : "retryFromStart")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              disabled={route === "unavailable" || workingId === job.id}
              onClick={() =>
                void abandon(job, async (work) => {
                  setWorkingId(job.id)
                  try {
                    await work()
                  } finally {
                    setWorkingId(undefined)
                  }
                })
              }
            >
              {t("abandon")}
            </Button>
            {refusalOf(job) ? (
              <p id={refusalId(job)} className="basis-full text-muted-foreground">
                {refusalOf(job)}
              </p>
            ) : null}
          </div>
        ))}
      </div>
      {confirmDialog}
      {abandonDialog}
    </NoticeItem>
  )
}
