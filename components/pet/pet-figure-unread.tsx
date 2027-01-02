"use client"

// What the figure shows of an unread pet conversation (ADR-0273, plan WP4): a
// count badge on the figure and, above it in the window's headroom, a bubble
// with the latest message's preview. The bubble opens the pet card (as a tap
// on the figure does) and can be put away until the next message;
// do not disturb holds it back while the badge stays. The data comes from the
// main window in the figure snapshot (`PetFigureUnread`).

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { XIcon } from "lucide-react"
import type { PetFigureUnread } from "@/lib/pet/figure/bridge"
import { cn } from "@/lib/utils"

/** The badge's text: the count, capped. */
export function petFigureBadgeLabel(count: number): string {
  return count > 9 ? "9+" : String(count)
}

export interface PetFigureBadgeProps {
  count: number
  onOpen: () => void
  className?: string
}

export function PetFigureBadge({ count, onOpen, className }: PetFigureBadgeProps) {
  const t = useTranslations("pet.figure")
  if (count <= 0) return null
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t("unread", { count })}
      data-testid="pet-figure-badge"
      className={cn(
        "absolute end-1 top-1 flex h-6 min-w-6 items-center justify-center rounded-full bg-primary px-1.5 text-2xs font-semibold tabular-nums text-primary-foreground shadow-sm focus-visible:ring-2 focus-visible:ring-ring",
        className
      )}
    >
      {petFigureBadgeLabel(count)}
    </button>
  )
}

export interface PetFigureBubbleProps {
  unread: PetFigureUnread
  /** Do not disturb is on: the bubble waits, the badge stays. */
  resting: boolean
  onOpen: () => void
}

/** The latest unread message's preview above the figure. */
export function PetFigureBubble({ unread, resting, onOpen }: PetFigureBubbleProps) {
  const t = useTranslations("pet.figure.bubble")
  const [dismissed, setDismissed] = useState<string | number>()
  const [fading, setFading] = useState<string | number>()
  const reply = unread.reply
  const key = unread.target?.messageId ?? reply?.at
  const visible = !!reply && !resting && dismissed !== key
  useEffect(() => {
    if (!visible) return
    const fade = setTimeout(() => setFading(key), 5000)
    const close = setTimeout(() => setDismissed(key), 5200)
    return () => {
      clearTimeout(fade)
      clearTimeout(close)
      setFading(undefined)
    }
  }, [key, visible])
  if (!visible) return null
  return (
    <div
      data-testid="pet-figure-bubble"
      className={cn(
        "relative mb-2 flex max-w-[calc(100vw-1rem)] items-center gap-1 rounded-2xl border border-border bg-popover py-1.5 ps-3 pe-1 text-popover-foreground shadow-md motion-safe:transition-opacity motion-safe:duration-200",
        fading === key && "pointer-events-none opacity-0"
      )}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={t("open")}
        data-testid="pet-figure-bubble-open"
        className="min-w-0 flex-1 text-start text-xs leading-snug focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
      >
        <span className="block truncate">{reply.text}</span>
      </button>
      <button
        type="button"
        onClick={() => setDismissed(key)}
        aria-label={t("dismiss")}
        data-testid="pet-figure-bubble-dismiss"
        className="shrink-0 rounded-full p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <XIcon className="size-3.5" aria-hidden />
      </button>
      {/* The tail, pointing down at the figure. */}
      <span
        aria-hidden
        className="absolute -bottom-1.5 left-1/2 size-3 -translate-x-1/2 rotate-45 border-r border-b border-border bg-popover"
      />
    </div>
  )
}
