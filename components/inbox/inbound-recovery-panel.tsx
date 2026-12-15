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
import { useInboxWriteRoute } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import {
  resolveRemoteRecovery,
  type InboundRecoveryJob,
} from "@/hooks/connectors/use-inbound-recovery-jobs"
import { NoticeItem } from "./notices/notice-item"

export interface InboundRecoveryNoticeProps {
  jobs: InboundRecoveryJob[]
}

export function InboundRecoveryNotice({ jobs }: InboundRecoveryNoticeProps) {
  const t = useTranslations("inbox.inboundRecovery")
  const route = useInboxWriteRoute()
  const resultText = useTranslations("inbox.needsMe")
  const [workingId, setWorkingId] = useState<string>()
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
            {t("message", { id: job.sourceMessageId, reason: job.recoveryReason ?? t("unknown") })}
          </p>
        ),
        confirmLabel: t("retryConfirmAction"),
        destructive: true,
        testid: "inbound-recovery-retry-confirm",
      })
      if (!confirmed) return
    }
    setWorkingId(id)
    try {
      if (route === "remote") {
        if (!(await resolveRemoteRecovery(job, action))) toast.info(resultText("toasts.refused"))
        return
      }
      const changed =
        action === "continue"
          ? (await resumeCrashedAgentRun(job.executionRunId ?? "")).resumed
          : action === "retry"
            ? await retryConnectorInboundJobFromStart(id, { confirmed: true })
            : await dismissConnectorInboundJobRecovery(id)
      if (changed && action !== "dismiss") await getBus().resumeInboundJob(id)
    } catch {
      toast.error(resultText("actionFailed"))
    } finally {
      setWorkingId(undefined)
    }
  }

  return (
    <NoticeItem severity="warning" title={t("title")} data-testid="inbound-recovery-panel">
      <p className="mt-0.5 text-muted-foreground">{t("description")}</p>
      <div className="mt-1 space-y-1">
        {jobs.map((job) => (
          <div key={job.id} className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 truncate">
              {t("message", {
                id: job.sourceMessageId,
                reason: job.recoveryReason ?? t("unknown"),
              })}
            </span>
            <Button
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              disabled={route === "unavailable" || workingId === job.id}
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
          </div>
        ))}
      </div>
      {confirmDialog}
    </NoticeItem>
  )
}
