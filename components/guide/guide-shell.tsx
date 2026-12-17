"use client"

import type { ReactNode } from "react"

import { GUIDE_BODY_ENTER, GUIDE_SHELL_ENTER } from "./guide-motion"
import { cn } from "@/lib/utils"

export interface GuideShellProps {
  /** The row across the top — a `GuideWindowBar`. */
  windowBar: ReactNode
  /** The narrative half — a `GuideNarrativePanel`. */
  panel: ReactNode
  /** Keys the body, so only it replays its entrance on a step change. */
  bodyKey: string
  children: ReactNode
  /** Sticky action row. Kept out of the scroll so it never scrolls away. */
  footer?: ReactNode
  /** Prefix for `${prefix}-shell`, `-step-body`, `-actions`. */
  testIdPrefix: string
  /** Extra `data-*` hooks for the flow (the pairing client, the scene state). */
  dataAttributes?: Record<`data-${string}`, string | undefined>
}

/**
 * The window a full-window guide renders into (ADR-0193).
 *
 * `/onboarding` and `/pair` are both first-contact flows that own the whole
 * window, and each built this frame by hand — the pairing copy without the
 * entrance, without the window bar and with a narrower body. This is the one
 * frame; the flows supply the bar, the panel and the step body.
 *
 * **Hoisted above the steps, and that is load-bearing.** Each step is a
 * different component type, so a shell rendered per step would be torn down on
 * every transition, remounting the "persistent" panel and replaying the whole
 * window's entrance. Here only the keyed body and the keyed scene swap.
 *
 * ```
 * ┌────────────────────┬─────────────────────────┐
 * │ ← Cognia           │                 – □ ×   │  floating window bar (overlay)
 * │ narrative panel    │  step body (scrolls)    │
 * │ (mesh bleeds y=0)  ├─────────────────────────┤
 * │                    │  actions (sticky)       │
 * └────────────────────┴─────────────────────────┘
 * ```
 *
 * **The window bar floats over the split.** `GuideWindowBar` is transparent
 * and borderless by design; stacking it as an in-flow row above the split
 * chopped the narrative panel's top-left radial mesh and vertical hairline off
 * flat at `y = 40px` right under the macOS traffic lights. Positioning it as an
 * overlay lets the mesh and divider run continuously to `y = 0`, while both
 * columns reserve top inset (`2.5rem` + safe area) so content and scrollbars
 * clear the drag region and window buttons.
 *
 * **It owns a definite height.** Guided routes suppress the desktop chrome, so
 * this element *is* the viewport there: `h-[100dvh]`, `overflow-hidden`, an
 * opaque background (the wallpaper layer is a fixed `body::before`, and there
 * is no shell behind this to cover it). On mobile the wrapper hands it a
 * `h-[100dvh]` flex column, and `flex-1 min-h-0` wins there because
 * flex-basis governs a column child's main size — one class list serves both.
 */
export function GuideShell({
  windowBar,
  panel,
  bodyKey,
  children,
  footer,
  testIdPrefix,
  dataAttributes,
}: GuideShellProps) {
  return (
    <div
      className={cn(
        "relative flex h-[100dvh] min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-background text-foreground",
        GUIDE_SHELL_ENTER
      )}
      data-testid={`${testIdPrefix}-shell`}
      {...dataAttributes}
    >
      <div
        className="pointer-events-none absolute inset-x-0 top-0 z-10 safe-area-pt [&>*]:pointer-events-auto"
        data-testid={`${testIdPrefix}-window-bar-layer`}
      >
        {windowBar}
      </div>

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        {panel}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col md:pt-[calc(env(safe-area-inset-top,0px)+2.5rem)]">
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <div
              key={bodyKey}
              className={cn(
                "mx-auto flex w-full max-w-[38rem] flex-1 flex-col justify-center-safe px-6 py-8 sm:px-10 lg:py-12",
                GUIDE_BODY_ENTER
              )}
              data-testid={`${testIdPrefix}-step-body`}
            >
              {children}
            </div>
          </div>

          {footer && (
            <footer
              className="shrink-0 border-t border-border/60 px-6 py-4 sm:px-10"
              data-testid={`${testIdPrefix}-actions`}
            >
              <div className="mx-auto flex w-full max-w-[38rem] items-center justify-between gap-3">
                {footer}
              </div>
            </footer>
          )}
        </div>
      </div>
    </div>
  )
}
