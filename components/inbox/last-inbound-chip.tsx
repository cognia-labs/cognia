"use client"

/**
 * Compact "last inbound X ago" chip.
 *
 * Reads the newest `inbound.received` audit row for the conversation via
 * `useLastInboundForConversation`. Hides itself when no inbound has ever landed
 * (empty conversation) rather than showing a `Last message —` placeholder.
 *
 * Lifted out of `conversation-header.tsx` when the header's twenty controls
 * moved behind an overflow popover — it owns a 30s interval and four
 * pluralisation branches, so it earns its own file and suite.
 */

import { useTranslations } from "next-intl"
import { InboxChip } from "./inbox-chip"
import { useLastInboundForConversation } from "@/hooks/connectors/use-last-inbound"
import { useSharedNow } from "@/hooks/use-shared-now"

export function LastInboundChip({ conversationKey }: { conversationKey: string }) {
  const t = useTranslations("inbox.conversationHeader")
  const lastAt = useLastInboundForConversation(conversationKey)
  // Shares one visibility-aware 30s ticker across all inbox chips and starts
  // zero timers when the conversation has no inbound messages yet.
  const now = useSharedNow(30_000, lastAt !== null)

  if (lastAt === null) return null

  const ageMs = Math.max(0, now - lastAt)
  const label = (() => {
    const minutes = Math.round(ageMs / 60_000)
    if (minutes < 1) return t("lastInboundJustNow")
    if (minutes < 60) return t("lastInboundMinutes", { minutes })
    const hours = Math.round(minutes / 60)
    if (hours < 48) return t("lastInboundHours", { hours })
    const days = Math.round(hours / 24)
    return t("lastInboundDays", { days })
  })()

  return (
    <InboxChip
      data-testid="conversation-header-last-inbound"
      tooltip={t("lastInboundTooltip", { time: new Date(lastAt).toLocaleString() })}
    >
      {label}
    </InboxChip>
  )
}
