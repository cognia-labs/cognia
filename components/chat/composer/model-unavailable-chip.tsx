"use client"

/**
 * The model chip while no model can serve the send (ADR-0270, amendment A2).
 *
 * The picker named a model even when none could be reached, which read as
 * "this will run on Sonnet" right above a send button that would not. In its
 * place the row shows the notice's chip label, dashed with a key, and opens
 * the notice's action — the ways to connect — instead of a model list nobody
 * could use.
 */

import { KeyRoundIcon } from "lucide-react"

import { WelcomeNoticeActionMenu } from "@/components/chat/welcome/welcome-notice-choices"
import { Button } from "@/components/ui/button"
import type { WelcomeNotice } from "@/lib/chat/welcome-notice"
import { cn } from "@/lib/utils"

export interface ModelUnavailableChipProps {
  /** A notice with `model` set. */
  notice: WelcomeNotice
  className?: string
}

export function ModelUnavailableChip({ notice, className }: ModelUnavailableChipProps) {
  const label = notice.model?.chipLabel ?? notice.title
  const chip = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={cn(
        className,
        "border border-dashed border-warning/60 bg-warning/10 text-warning-ink",
        "hover:border-warning hover:bg-warning/15 hover:text-warning-ink",
        "dark:border-warning/60 dark:bg-warning/10 dark:hover:bg-warning/15"
      )}
      aria-label={notice.action ? `${label} — ${notice.action.label}` : label}
      data-testid="composer-model-unavailable"
    >
      <KeyRoundIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{label}</span>
    </Button>
  )
  if (!notice.action) return chip
  return (
    <WelcomeNoticeActionMenu action={notice.action} align="start" side="top">
      {chip}
    </WelcomeNoticeActionMenu>
  )
}
