"use client"

// What the figure shows of an unread pet conversation (ADR-0273, plan WP4): a
// count badge on the figure and, above it in the window's headroom, a bubble
// with the latest message's preview. The bubble opens the pet conversation
// (as a tap on the figure does) and can be put away until the next message;
// do not disturb holds it back while the badge stays. The data comes from the
// main window in the figure snapshot (`PetFigureUnread`).

import { useState } from "react"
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
  className?: string
}

/** The unread count on the figure's corner. Purely visual: a tap goes to the figure. */
export function PetFigureBadge({ count, className }: PetFigureBadgeProps) {
  const t = useTranslations("pet.figure")
  if (count <= 0) return null
  return (
    <span
      role="status"
      aria-label={t("unread", { count })}
      data-testid="pet-figure-badge"
      className={cn(
        "pointer-events-none absolute end-1 top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-2xs font-semibold tabular-nums text-primary-foreground shadow-sm",
        className
      )}
    >
      {petFigureBadgeLabel(count)}
    </span>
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
  // The message the person put away; a newer one brings the bubble back.
  const [dismissedAt, setDismissedAt] = useState<number | null>(null)
  const reply = unread.reply
  if (!reply || resting || reply.at === dismissedAt) return null
  return (
    <div
      data-testid="pet-figure-bubble"
      className="relative mb-2 flex max-w-[calc(100vw-1rem)] items-start gap-1 rounded-2xl border border-border bg-popover py-1.5 ps-3 pe-1 text-popover-foreground shadow-md"
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={t("open")}
        data-testid="pet-figure-bubble-open"
        className="min-w-0 flex-1 text-start text-xs leading-snug focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md"
      >
        <span className="line-clamp-3 text-pretty">{reply.text}</span>
      </button>
      <button
        type="button"
        onClick={() => setDismissedAt(reply.at)}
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
