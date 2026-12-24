"use client"

/**
 * Durable inbound jobs for this conversation that stalled mid-flight and need
 * an operator decision.
 *
 * Presentation only — `useInboundRecoveryJobs` owns the query and
 * `InboxNoticeArea` decides whether to mount it.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { Button } from "@/components/ui/button"
import {
  dismissConnectorInboundJobRecovery,
  retryConnectorInboundJobFromStart,
} from "@/lib/db/connector-inbound-jobs"
import { resumeCrashedAgentRun } from "@/lib/ai/agent/recovery/reconcile-crashed-runs"
import { getBus } from "@/lib/connectors/bus"
import { toast } from "sonner"
import { useInboundRecoveryText } from "./use-inbound-recovery-text"
import { useInboxWriteRoute } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import {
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
  action: "continue" | "retry" | "dismiss"
): Promise<InboundRecoveryOutcome> {
  if (action === "continue") {
    const outcome = await resumeCrashedAgentRun(job.executionRunId ?? "")
    if (!outcome.resumed) return { changed: false, reason: outcome.reason }
  } else {
    const changed =
      action === "retry"
        ? await retryConnectorInboundJobFromStart(job.id, { confirmed: true })
        : await dismissConnectorInboundJobRecovery(job.id)
    if (!changed) return { changed: false, reason: "inbound-job-not-recoverable" }
  }
  if (action !== "dismiss") await getBus().resumeInboundJob(job.id)
  return { changed: true }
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

  if (jobs.length === 0) return null

  const resolve = async (
    job: InboundRecoveryJob,
    action: "continue" | "retry" | "dismiss"
  ): Promise<void> => {
    const { id } = job
    if (action === "retry") {
      const confirmed = await confirm({
        title: t("retryConfirmTitle"),
        description: t("retryWarning"),
        details: (
          <p className="truncate text-muted-foreground">
            {t("message", {
              id: job.sourceMessageId,
              reason: reasonText.parked(job.recoveryReason),
            })}
          </p>
        ),
        confirmLabel: t("retryConfirmAction"),
        destructive: true,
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
    job.executionRunId ? refusals[job.id] : reasonText.refused("missing-run-id")

  return (
    <NoticeItem severity="warning" title={t("title")} data-testid="inbound-recovery-panel">
      <p className="mt-0.5 text-muted-foreground">{t("description")}</p>
      <div className="mt-1 space-y-1">
        {jobs.map((job) => (
          <div key={job.id} className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 truncate">
              {t("message", {
                id: job.sourceMessageId,
                reason: reasonText.parked(job.recoveryReason),
              })}
            </span>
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
            <Button
              size="sm"
              variant="destructive"
              className="h-6 px-2 text-[11px]"
              disabled={route === "unavailable" || workingId === job.id}
              onClick={() => void resolve(job, "retry")}
            >
              {t("retryFromStart")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-6 px-2 text-[11px]"
              disabled={route === "unavailable" || workingId === job.id}
              onClick={() => void resolve(job, "dismiss")}
            >
              {t("dismiss")}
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
    </NoticeItem>
  )
}
