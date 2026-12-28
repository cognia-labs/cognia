"use client"

/**
 * What a person can say about a message nobody knows the fate of: it arrived,
 * give it up, or send it again knowing it may arrive twice. The same three
 * wherever the message is shown.
 */

import { useRef, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"

import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { Button } from "@/components/ui/button"
import { settleUnknownDelivery } from "@/lib/connectors/inbox-writes"
import { INBOX_WRITE_COMMANDS } from "@/lib/connectors/inbox-writes/route"
import { useInboxWriteReadiness } from "@/lib/connectors/inbox-writes/use-inbox-write-route"
import type { UnknownDeliveryDecision } from "@/lib/connectors/outbound-decisions"
import type { OutboundJobRow } from "@/lib/db/connector-types"
import { awaitsDeliveryVerdict } from "@/lib/db/outbound-jobs"

const CHOICES: readonly {
  decision: UnknownDeliveryDecision
  variant: "default" | "outline" | "ghost"
}[] = [
  { decision: "delivered", variant: "default" },
  { decision: "resend", variant: "outline" },
  { decision: "abandoned", variant: "ghost" },
]

export function UnknownDeliveryActions({ job }: { job: OutboundJobRow }) {
  const t = useTranslations("inbox.unknownDelivery")
  const { confirm, dialog } = useConfirmDialog()
  const [busy, setBusy] = useState(false)
  // A second click can come before the first one has drawn the buttons disabled.
  const deciding = useRef(false)
  const { route, availability } = useInboxWriteReadiness(INBOX_WRITE_COMMANDS.unfinished)

  // A paired Host's message is that Host's to settle.
  if (!awaitsDeliveryVerdict(job) || (job.syncedFromHost === true) !== (route === "remote"))
    return null
  if (availability.state !== "available")
    return <p className="text-xs text-muted-foreground">{t("settleOnHost")}</p>

  const decide = async (decision: UnknownDeliveryDecision) => {
    if (deciding.current) return
    deciding.current = true
    try {
      if (
        decision === "resend" &&
        !(await confirm({
          title: t("resendTitle"),
          description: t("resendDescription"),
          confirmLabel: t("resend"),
        }))
      )
        return
      setBusy(true)
      if (await settleUnknownDelivery(job.id, decision)) toast.success(t(`done.${decision}`))
      else toast.info(t("alreadyDecided"))
    } catch {
      toast.error(t("failed"))
    } finally {
      deciding.current = false
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {CHOICES.map(({ decision, variant }) =>
        // A send its provider reviewed cannot be repeated under the same approval.
        decision === "resend" && job.pendingReceipt ? null : (
          <Button
            key={decision}
            type="button"
            size="sm"
            variant={variant}
            className="h-7 px-2.5 text-xs"
            disabled={busy}
            data-testid={`unknown-delivery-${decision}-${job.id}`}
            onClick={() => void decide(decision)}
          >
            {t(decision)}
          </Button>
        )
      )}
      {dialog}
    </div>
  )
}

/** What is known about such a message: the last attempt, and what the platform showed. */
export function UnknownDeliveryNote({ job }: { job: OutboundJobRow }) {
  const t = useTranslations("inbox.unknownDelivery")
  const locale = useLocale()
  if (!awaitsDeliveryVerdict(job)) return null
  const time = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" })
  const parts = job.deliveredParts?.length ?? 0
  return (
    <div className="space-y-0.5 text-xs text-muted-foreground">
      <p>
        {job.platformCheckedAt === undefined
          ? t("unchecked")
          : t("checked", { time: time.format(job.platformCheckedAt) })}
      </p>
      <p>
        {t("sentAt", { time: time.format(job.claimedAt ?? job.createdAt) })}
        {parts > 0 ? ` · ${t("partial", { count: parts })}` : null}
      </p>
    </div>
  )
}
