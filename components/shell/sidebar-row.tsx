"use client"

/**
 * The expanded sidebar's row primitive.
 *
 * It used to live beside the shell navigation's labelled rows
 * (`sidebar-nav-section.tsx`), which drew the rail's destinations inside the
 * sidebar on `/`. ADR-0270 §2 keeps the icon rail on screen everywhere, so the
 * sidebar holds conversations only and that section is gone; the row it
 * shared with the guild accordion stays here.
 */

import type { ComponentPropsWithRef, ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"
import { MotionSelectionIndicator } from "@/components/chat/motion/motion-reveal"
import { useSidebarRowRoving } from "./sidebar-row-roving"

/** One highlight travels between every row of the expanded sidebar. */
const SIDEBAR_SELECTION_GROUP = "sidebar-nav-selection"

export interface SidebarRowProps extends Omit<
  ComponentPropsWithRef<"button">,
  "children" | "onClick"
> {
  active?: boolean
  pending?: boolean
  onClick?: () => void
  /**
   * Draw the travelling selection tint behind an active row. Off for rows
   * whose "active" is *open* rather than *selected* (the guild accordion
   * headers): those read as headings — bold, no fill — not as a choice.
   */
  highlight?: boolean
  /** Rows the tint travels between. Two selections on screen at once need two. */
  highlightGroup?: string
  /** Before the icon slot: a disclosure chevron for collapsible rows. */
  leading?: ReactNode
  /** Leading glyph — an icon, an avatar, a chevron. */
  icon: ReactNode
  label: string
  /** Trailing content (count, chevron), drawn after the label. */
  trailing?: ReactNode
  /** Sets `aria-current="page"` when active; `false` for pure toggles. */
  current?: boolean
  testId?: string
}

/**
 * The sidebar's row: 28px, icon + label, the shared travelling highlight
 * behind it. Used by the guild accordion headers and the list's own rows so
 * they read as one list. Rest props (and `ref`) reach the
 * button, so it can be a Radix `asChild` trigger directly.
 */
export function SidebarRow({
  active = false,
  pending,
  onClick,
  highlight = true,
  highlightGroup = SIDEBAR_SELECTION_GROUP,
  leading,
  icon,
  label,
  trailing,
  current = true,
  className,
  testId,
  ...rest
}: SidebarRowProps) {
  // One tab stop for the whole sidebar, arrows between rows — but only inside
  // a `SidebarRowsScope`; elsewhere (the icon column, the mobile Sheet) this
  // reports `inScope: false` and the row keeps its plain behaviour.
  const roving = useSidebarRowRoving(testId, active)
  return (
    <Button
      type="button"
      variant="ghost"
      {...rest}
      aria-busy={pending ?? rest["aria-busy"]}
      {...roving.rowProps}
      tabIndex={rest.tabIndex ?? roving.tabIndex}
      onKeyDown={(event) => {
        rest.onKeyDown?.(event)
        if (!event.defaultPrevented) roving.onKeyDown?.(event)
      }}
      onFocus={(event) => {
        rest.onFocus?.(event)
        roving.onFocus?.()
      }}
      onClick={onClick}
      aria-current={active && current ? "page" : undefined}
      data-active={active || undefined}
      data-testid={testId}
      className={cn(
        "relative h-7 w-full min-w-0 justify-start gap-2.5 rounded-md px-2 text-[13px] font-normal has-[[data-navigation-artwork]]:h-9",
        active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
        className
      )}
    >
      <MotionSelectionIndicator
        groupId={highlightGroup}
        active={active && highlight}
        className="absolute inset-0 rounded-md bg-primary/10"
      />
      {leading ? (
        <span className="relative -ml-0.5 flex size-4 shrink-0 items-center justify-center [&>svg]:size-3.5">
          {leading}
        </span>
      ) : null}
      <span className="relative flex size-4 shrink-0 items-center justify-center has-[[data-navigation-artwork]]:size-7 [&>svg]:size-4">
        {/* Preserve the artwork selector and its row height throughout navigation. */}
        <span
          className={cn("flex items-center justify-center [&>svg]:size-4", pending && "invisible")}
        >
          {icon}
        </span>
        {pending ? <Spinner className="absolute inset-0 m-auto size-4" /> : null}
      </span>
      <span className="relative min-w-0 flex-1 truncate text-left">{label}</span>
      {trailing ? <span className="relative flex shrink-0 items-center">{trailing}</span> : null}
    </Button>
  )
}
