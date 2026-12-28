"use client"

/**
 * Tells that a conversation may be missing messages because its bot was
 * offline, and reads them back where the platform allows it.
 */

import { useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { Loader2Icon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
  dismissMissedHistory,
  loadConversationHistory,
  type ConversationHistoryState,
} from "@/lib/connectors/inbox-writes/history"
import { NoticeItem } from "./notices/notice-item"

export interface HistoryGapNoticeProps {
  conversationKey: string
  adapterId: string
  sessionId?: string
  state: ConversationHistoryState
  onChanged: () => void
}

/** Whether `state` holds anything a person should see. */
export function hasHistoryNotice(
  state: ConversationHistoryState | null
): state is ConversationHistoryState {
  return Boolean(state?.gap || state?.shownOnly)
}

export function HistoryGapNotice({
  conversationKey,
  adapterId,
  sessionId,
  state,
  onChanged,
}: HistoryGapNoticeProps) {
  const t = useTranslations("inbox.historyGap")
  const tLoad = useTranslations("inbox.loadEarlier")
  const format = useFormatter()
  const [busy, setBusy] = useState(false)
  const { gap, missed, shownOnly } = state
  const scope = { conversationKey, adapterId, ...(sessionId ? { sessionId } : {}) }
  const canRead = missed === "readable" || missed === "caught_up"
  const range = gap && {
    range: format.dateTimeRange(gap.from, gap.to, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }),
  }

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    try {
      await work()
      onChanged()
    } catch {
      toast.error(t("failed"))
    } finally {
      setBusy(false)
    }
  }
  const load = () =>
    run(async () => {
      const outcome = await loadConversationHistory(scope, "missed")
      if (outcome.status === "failed") toast.error(tLoad("error"))
      else if (outcome.status === "unavailable") toast.error(tLoad(`reason.${outcome.reason}`))
      else if (outcome.more) toast.info(t("partly", { count: outcome.inserted }))
      else if (outcome.inserted > 0) toast.success(t("filled", { count: outcome.inserted }))
      else toast.info(t("nothingMissing"))
    })

  const reading = gap?.state === "reading"
  return (
    <NoticeItem
      severity={gap && !reading ? "warning" : "info"}
      data-testid="history-gap-notice"
      title={
        gap && range
          ? t(reading ? "reading" : gap.state === "failed" ? "broke" : "open", range)
          : t("shownOnly", { count: shownOnly ?? 0 })
      }
      actions={
        gap && !reading && canRead ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-6 gap-1 px-2 text-[11px]"
            disabled={busy}
            onClick={() => void load()}
          >
            {busy ? <Loader2Icon className="size-3 animate-spin" aria-hidden /> : null}
            {t(gap.state === "failed" ? "retry" : "load")}
          </Button>
        ) : undefined
      }
      onDismiss={() => void run(() => dismissMissedHistory(scope))}
      dismissLabel={t("dismiss")}
      dismissTestId="history-gap-dismiss"
    >
      {gap && !reading && !canRead ? (
        <p className="mt-0.5 text-muted-foreground">{t("cannotRead")}</p>
      ) : null}
      {gap && shownOnly ? (
        <p className="mt-0.5 text-muted-foreground">{t("shownOnly", { count: shownOnly })}</p>
      ) : null}
    </NoticeItem>
  )
}
