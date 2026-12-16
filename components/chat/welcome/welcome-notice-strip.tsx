"use client"

/**
 * The welcome's notice strip (ADR-0270, amendment A1): one line inside the
 * composer's border, above the context bar. It names the problem, says what
 * still works, and carries the notice's one action.
 *
 * Like the context bar, the strip is drawn as the card's top edge rather than
 * as a block above it. The repairs are scoped to the hero slot's container
 * (`data-ctxbar-scope`), the same hook the context bar uses:
 *
 * 1. with a context bar under it, the bar's top corners square off, and the
 *    bar's focus halo loses its top edge, which would paint into the strip;
 * 2. with no context bar (an empty conversation's composer), the composer's
 *    own top corners square off, its top padding drops out and the empty chip
 *    row hides, exactly as under the context bar; a docked composer's scrim
 *    also drops its top padding, which would open a gap under the strip;
 * 3. the strip draws the card's ring on its top and sides as inset shadows,
 *    and on focus-within the ring deepens and grows the card's soft halo
 *    outward, so the fused unit lights as one.
 *
 * Collapsing the strip moves nothing else: the composer's position is the
 * same with and without it, apart from the strip's own height.
 * `WelcomeNoticeStripSlot` is where a host draws it: the strip slides open
 * and shut there (snapping under reduced motion) instead of the composer
 * jumping by its height.
 */

import { AlertCircleIcon, ArrowRightIcon } from "lucide-react"
import { AnimatePresence, motion } from "motion/react"
import { useState } from "react"

import { Button } from "@/components/ui/button"
import type { WelcomeNotice } from "@/lib/chat/welcome-notice"
import { mobileTransition, useReducedMotionTransition } from "@/lib/ui/motion"
import { cn } from "@/lib/utils"

import { WelcomeNoticeActionMenu } from "./welcome-notice-choices"

const FUSE_CSS = `
[data-ctxbar-scope]:has([data-welcome-notice-fused]) [data-ctxbar-fused]{border-top-left-radius:0;border-top-right-radius:0}
[data-ctxbar-scope]:has([data-welcome-notice-fused]):focus-within [data-ctxbar-fused]{box-shadow:inset 0 1px 0 var(--ctxbar-edge),inset 1px 0 0 var(--ctxbar-edge),inset -1px 0 0 var(--ctxbar-edge),-4px 0 0 0 var(--ctxbar-halo),4px 0 0 0 var(--ctxbar-halo)}
[data-ctxbar-scope]:has([data-welcome-notice-fused]):not(:has([data-ctxbar-fused])) [data-composer-skin]{border-top-left-radius:0;border-top-right-radius:0;padding-top:0}
[data-ctxbar-scope]:has([data-welcome-notice-fused]) .composer-scrim{padding-top:0}
[data-ctxbar-scope]:has([data-welcome-notice-fused]):not(:has([data-ctxbar-fused])) [data-composer-skin]>[class*="self-start"]:not(:has([data-chip-flow]>:not([id^="Dnd"]))){display:none}
[data-welcome-notice-fused]{--notice-edge:color-mix(in oklab,var(--foreground) 7%,transparent);box-shadow:inset 0 1px 0 var(--notice-edge),inset 1px 0 0 var(--notice-edge),inset -1px 0 0 var(--notice-edge)}
[data-ctxbar-scope]:focus-within [data-welcome-notice-fused]{--notice-edge:color-mix(in oklab,var(--foreground) 16%,transparent);--notice-halo:color-mix(in oklab,var(--foreground) 5%,transparent);box-shadow:inset 0 1px 0 var(--notice-edge),inset 1px 0 0 var(--notice-edge),inset -1px 0 0 var(--notice-edge),0 -4px 0 0 var(--notice-halo),-4px 0 0 0 var(--notice-halo),4px 0 0 0 var(--notice-halo)}
`

export interface WelcomeNoticeStripProps {
  notice: WelcomeNotice
  className?: string
}

export function WelcomeNoticeStrip({ notice, className }: WelcomeNoticeStripProps) {
  const Icon = notice.icon ?? AlertCircleIcon
  const action = notice.action
  return (
    <>
      <style>{FUSE_CSS}</style>
      <div
        role="status"
        data-welcome-notice-fused
        data-testid="welcome-notice-strip"
        className={cn(
          "@container/notice relative z-10 -mb-px flex min-h-9 items-center gap-2 rounded-t-2xl px-3 py-1.5 text-xs",
          "bg-[color-mix(in_oklab,var(--warning)_9%,var(--card))]",
          "transition-[box-shadow] duration-200 ease-[cubic-bezier(.215,.61,.355,1)]",
          className
        )}
      >
        <Icon className="size-3.5 shrink-0 text-warning-ink" aria-hidden />
        {/* One line: the title stays whole (capped at the row), and what still
            works gives way first — an ellipsis on a mid-width box, and gone on
            a phone's, where a few letters of it would say nothing. */}
        <p className="flex min-w-0 flex-1 items-baseline gap-x-1.5">
          <span className="max-w-full shrink-0 truncate font-medium text-foreground">
            {notice.title}
          </span>
          {notice.description ? (
            <span className="hidden min-w-0 truncate text-muted-foreground @md/notice:inline">
              <span aria-hidden>· </span>
              {notice.description}
            </span>
          ) : null}
        </p>
        {action ? (
          <WelcomeNoticeActionMenu action={action}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 shrink-0 gap-1 rounded-full bg-background px-2.5 text-xs font-medium pointer-coarse:h-9"
              data-testid="welcome-notice-action"
            >
              {action.label}
              <ArrowRightIcon className="size-3" aria-hidden />
            </Button>
          </WelcomeNoticeActionMenu>
        ) : null}
      </div>
    </>
  )
}

export interface WelcomeNoticeStripSlotProps {
  /** The notice to draw as a strip, or `null` for none. */
  notice: WelcomeNotice | null
  /** The column geometry the strip shares with the composer card. */
  className?: string
}

/**
 * The strip's place above a composer. It opens and closes by height with the
 * shared motion tokens, clipped only while it moves: at rest the strip's focus
 * halo draws outside the slot. A notice already there on mount does not
 * animate in.
 */
export function WelcomeNoticeStripSlot({ notice, className }: WelcomeNoticeStripSlotProps) {
  const transition = useReducedMotionTransition(mobileTransition("fast"))
  // Clipped only while the height moves. Driven by the animation's own
  // events rather than `transitionEnd`, which a mount without an entrance
  // (`initial={false}`) never reaches.
  const [moving, setMoving] = useState(false)
  return (
    <AnimatePresence initial={false}>
      {notice ? (
        <motion.div
          key="welcome-notice-strip"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={transition}
          onAnimationStart={() => setMoving(true)}
          onAnimationComplete={() => setMoving(false)}
          style={{ overflow: moving ? "hidden" : "visible" }}
          className={className}
          data-testid="welcome-notice-strip-slot"
        >
          <WelcomeNoticeStrip notice={notice} />
        </motion.div>
      ) : null}
    </AnimatePresence>
  )
}
