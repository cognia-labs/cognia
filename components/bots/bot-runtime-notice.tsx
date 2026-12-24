"use client"

/**
 * Says out loud whether anything will actually run the Bots on this page.
 *
 * Every other control here is configuration, and configuration reads exactly
 * the same whether or not a runner exists. A standalone browser tab shows
 * armed triggers, bound credentials and an `enabled` status for a Bot that
 * will never fire once, and nothing else on the page distinguishes that from a
 * working installation.
 *
 * `local` is silent on purpose. A notice that appears in the healthy case is
 * one the reader learns to skip, and the healthy case is the one where the
 * rest of the console already tells the truth unaided.
 */

import { useTranslations } from "next-intl"
import { MonitorOffIcon, MonitorSmartphoneIcon } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { useBotRuntimeReach } from "@/hooks/bots/use-bot-runtime-reach"

export interface BotRuntimeNoticeProps {
  /**
   * Whether any Bot is installed. With none, "nothing will run" is advice
   * about a future install rather than a stranded Bot, so it is not drawn as
   * an error.
   */
  hasBots?: boolean
}

export function BotRuntimeNotice({ hasBots = true }: BotRuntimeNoticeProps = {}) {
  const t = useTranslations("bots")
  const reach = useBotRuntimeReach()

  if (reach === "local") return null

  return (
    <Alert
      // `w-full` inside `m-3` is the pane's width PLUS the margins — the
      // banner ends 24px too wide and its right edge is clipped by the pane.
      // `w-auto` lets flex stretch subtract the margins back out.
      className="m-3 mb-0 w-auto py-2"
      variant={reach === "none" && hasBots ? "destructive" : "default"}
      data-testid="bot-runtime-notice"
      data-reach={reach}
    >
      {reach === "none" ? (
        <MonitorOffIcon className="size-4" />
      ) : (
        <MonitorSmartphoneIcon className="size-4" />
      )}
      <AlertTitle>{t(`runtime.${reach}.title`)}</AlertTitle>
      <AlertDescription className="line-clamp-2 text-xs">
        {t(`runtime.${reach}.body`)}
      </AlertDescription>
    </Alert>
  )
}
