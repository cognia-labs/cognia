"use client"

/**
 * "Load earlier messages" bar for a platform conversation, on every device: the
 * one the bot runs on asks the platform.
 *
 * A bot that cannot read history keeps the bar, disabled and with the reason:
 * without it, "this chat has no earlier messages", "the bot cannot read them"
 * and "the page is broken" would look alike. `unavailable` goes before what
 * this device lacks, since connecting it to a Host would not help.
 */

import Link from "next/link"
import { useTranslations } from "next-intl"
import { Loader2Icon, HistoryIcon } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { CapabilityNotice } from "@/components/connectors/capability-notice"
import { cn } from "@/lib/utils"
import { useHistoryHydration } from "@/hooks/connectors/use-history-hydration"
import type { CapabilityUnavailable } from "@/lib/connectors/capability-availability"
import { inboxSessionHref } from "@/lib/inbox/conversation-href"

export interface HistoryLoadEarlierProps {
  conversationKey: string
  adapterId: string
  sessionId?: string
  /** Why this bot cannot fetch history, when it cannot. */
  unavailable?: CapabilityUnavailable
}

export function HistoryLoadEarlier({
  conversationKey,
  adapterId,
  sessionId,
  unavailable,
}: HistoryLoadEarlierProps) {
  const t = useTranslations("inbox.loadEarlier")
  const { hydrate, hydrating, blocked, outcome } = useHistoryHydration(
    conversationKey,
    adapterId,
    sessionId
  )

  const handleClick = async () => {
    const result = await hydrate()
    if (result.status === "loaded" && result.inserted > 0)
      toast.success(t("loaded", { count: result.inserted }))
  }

  if (unavailable) {
    return (
      <div
        className="flex flex-wrap items-center justify-center gap-x-2 border-b px-3 py-1.5"
        data-testid="history-load-earlier-unavailable"
      >
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1.5 text-xs text-muted-foreground"
          disabled
          aria-label={t("aria")}
        >
          <HistoryIcon className="h-3.5 w-3.5" />
          {t("button")}
        </Button>
        <CapabilityNotice availability={unavailable} className="text-[11px]" />
      </div>
    )
  }

  // One request, one answer: what it brought, or why it brought nothing.
  const elsewhere = outcome?.status === "loaded" ? outcome.elsewhere : undefined
  const failed = outcome !== null && outcome.status !== "loaded"
  const answer = !outcome
    ? null
    : outcome.status === "failed"
      ? t("error")
      : outcome.status === "unavailable"
        ? t(`reason.${outcome.reason}`)
        : outcome.inserted > 0
          ? null
          : elsewhere
            ? t("elsewhere", { count: elsewhere.count })
            : t(outcome.more ? "noneYet" : "none")

  return (
    <div className="flex flex-wrap items-center justify-center gap-x-2 border-b px-3 py-1.5">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 gap-1.5 text-xs text-muted-foreground"
        onClick={handleClick}
        disabled={blocked !== null || hydrating}
        aria-label={t("aria")}
      >
        {hydrating ? (
          <Loader2Icon className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <HistoryIcon className="h-3.5 w-3.5" />
        )}
        {hydrating ? t("loading") : t("button")}
      </Button>
      {blocked ? (
        <span className="text-xs text-muted-foreground">{t(`blocked.${blocked}`)}</span>
      ) : answer && !hydrating ? (
        <span
          className={cn("text-xs", failed ? "text-destructive" : "text-muted-foreground")}
          role="status"
        >
          {answer}
          {elsewhere ? (
            <>
              {" "}
              <Link
                className="underline underline-offset-2"
                href={inboxSessionHref(conversationKey, elsewhere.sessionId)}
              >
                {t("openElsewhere")}
              </Link>
            </>
          ) : null}
        </span>
      ) : null}
    </div>
  )
}
