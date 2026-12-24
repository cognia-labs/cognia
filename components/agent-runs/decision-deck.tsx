/**
 * The frame of one open question in the run dock: what is asked, the fields
 * that answer it, and its verbs. The same three zones, sizes and tones as the
 * decision dock over the chat composer, so a question looks the same wherever
 * it is answered.
 */

import { HandIcon } from "lucide-react"

import {
  DecisionIconBadge,
  DecisionPill,
  type DecisionTone,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"

export interface DecisionDeckProps {
  title: string
  description?: React.ReactNode
  /** A word beside the title: the tool, or how risky it is. */
  badge?: { label: string; tone?: DecisionTone }
  /** The verbs, least final first; the one that carries on is last. */
  actions?: React.ReactNode
  children?: React.ReactNode
  /** Set when the answer has fields: the deck is then their form. */
  onSubmit?: () => void
  className?: string
}

export function DecisionDeck({
  title,
  description,
  badge,
  actions,
  children,
  onSubmit,
  className,
  ...data
}: DecisionDeckProps & { [data: `data-${string}`]: string | undefined }) {
  const zones = (
    <>
      <div className="flex shrink-0 items-start gap-2.5 px-3.5 pt-3 pb-2">
        <DecisionIconBadge tone="warning" size="sm">
          <HandIcon />
        </DecisionIconBadge>
        <div className="min-w-0 flex-1 space-y-0.5">
          {/* Room for the dock's own button in the corner. */}
          <div className="flex flex-wrap items-center gap-1.5 pr-20">
            <h3 className="text-[13.5px] leading-snug font-semibold break-words">{title}</h3>
            {badge && <DecisionPill tone={badge.tone}>{badge.label}</DecisionPill>}
          </div>
          {description && (
            <div className="text-xs leading-relaxed text-muted-foreground">{description}</div>
          )}
        </div>
      </div>
      {children && (
        <div className="max-h-[36vh] min-h-0 space-y-3 overflow-y-auto px-3.5 pt-1 pb-3">
          {children}
        </div>
      )}
      {actions && (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 bg-muted/65 px-3.5 py-2">
          {actions}
        </div>
      )}
    </>
  )
  const frame = cn("flex min-w-0 flex-col text-sm", className)
  if (!onSubmit)
    return (
      <section aria-label={title} className={frame} {...data}>
        {zones}
      </section>
    )
  return (
    <form
      aria-label={title}
      className={frame}
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit()
      }}
      {...data}
    >
      {zones}
    </form>
  )
}
