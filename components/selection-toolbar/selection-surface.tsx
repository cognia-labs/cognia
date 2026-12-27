"use client"

/**
 * Shared chrome for every floating piece of the selection toolbar.
 *
 * The capsule, its menus and the two cards are separate surfaces stacked over
 * an arbitrary desktop. Hand-rolling tint, blur, border and shadow in each let
 * them drift apart, and over a moving background that reads as unrelated
 * widgets rather than as one toolbar.
 *
 * So the tint is declared once here, and the geometry goes through
 * `components/surface/surface.tsx`, which owns the tier, radius and elevation
 * scale for the whole app (ADR-0148). Surface paints `--surface-bg` opaquely by
 * default, and these overlays float over the user's own screen and must stay
 * glass, so the tier value is retuned per surface with a custom property. That
 * is exactly the seam Surface documents for this, and it keeps the style pack's
 * radius and elevation axes working, so a squared pack squares the toolbar too.
 */

import { useEffect, useId, useRef } from "react"
import { motion } from "motion/react"

import { Surface } from "@/components/surface/surface"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { cn } from "@/lib/utils"
import { MOBILE_DURATION, MOBILE_EASE } from "@/lib/ui/motion"
import type { SelectionToolbarPlacement } from "@/lib/tauri/selection-toolbar"

/** Border, blur and foreground. The tint travels separately, see below. */
export const SELECTION_GLASS = "border border-border/60 text-popover-foreground backdrop-blur-xl"

/**
 * The tint, as an inline custom property rather than as a class.
 *
 * `[data-surface-layer="overlay"] { --surface-bg: … }` in globals.css is
 * UNLAYERED, and Tailwind's arbitrary-property utilities live in
 * `@layer utilities`. An unlayered declaration beats every layered one whatever
 * its specificity, so a `[--surface-bg:…]` class on a `<Surface>` silently
 * loses and the tier paints opaque. That is the exact trap the settings panel
 * hit, and globals.css had to restate its override unlayered to escape it. An
 * inline style is not in a layer at all, so it wins without a second rule in a
 * stylesheet that cannot see this component.
 *
 * Icon-weight surfaces, meaning the capsule and the two menus. More
 * transparent than the sheet below, because there is no body text to keep
 * legible, so the desktop showing through is atmosphere rather than noise.
 */
export const SELECTION_GLASS_TINT = {
  "--surface-bg": "color-mix(in oklch, var(--popover) 92%, transparent)",
} as React.CSSProperties

/**
 * Text-weight surface, meaning the result sheet, which carries two full
 * paragraphs the user is asked to compare. Contrast wins over atmosphere there.
 */
export const SELECTION_SHEET_TINT = {
  "--surface-bg": "color-mix(in oklch, var(--popover) 97%, transparent)",
} as React.CSSProperties

/**
 * The shadow step of everything in the toolbar window.
 *
 * The window ends `SELECTION_SHADOW_PAD` from the content and cuts off what
 * reaches further. The shadow an overlay has inside the app does, and shows as
 * a hard edge under the toolbar.
 */
export const SELECTION_ELEVATION = 2

/** One hairline, used wherever a row of actions changes meaning. */
export function SelectionDivider({ className }: { className?: string }) {
  return <span aria-hidden className={cn("mx-0.5 h-5 w-px shrink-0 bg-border/70", className)} />
}

export interface SelectionListPanelProps {
  /**
   * Reported to Rust as a second hit rect. See `useSelectionToolbarGeometry`.
   * Without it every click in the panel reads as a click *away* and dismisses
   * the candidate before the click's own handler can use it.
   */
  containerRef: React.RefObject<HTMLElement | null>
  placement: SelectionToolbarPlacement
  reduceMotion: boolean
  label: string
  /** Item to land focus on when the panel opens or turns a page. */
  focusIndex?: number
  /** Identity of the page shown. Changing it places the focus again. */
  pageKey?: string
  className?: string
  children: React.ReactNode
}

/**
 * Move focus along a row or a column of controls, wrapping at both ends.
 * Returns whether the key was one of these, so the caller can leave the rest.
 */
export function moveRovingFocus(
  event: React.KeyboardEvent,
  items: readonly HTMLElement[],
  axis: "horizontal" | "vertical"
): boolean {
  const [previous, next] =
    axis === "horizontal" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"]
  const current = items.indexOf(document.activeElement as HTMLElement)
  const target = {
    [next]: current + 1,
    [previous]: current < 0 ? 0 : current - 1,
    Home: 0,
    End: items.length - 1,
  }[event.key]
  if (target === undefined || items.length === 0) return false
  event.preventDefault()
  items[(target + items.length) % items.length].focus()
  return true
}

/**
 * A focus-managed floating menu.
 *
 * ADR-0093 traded Radix's `DropdownMenu` for an inline panel, because a
 * portalled `position: fixed` menu sits outside the measured shell, so the
 * native window would never grow to contain it and `overflow: hidden` would
 * crop it. What Radix did for free is done here instead: roving focus, arrow
 * keys, Home/End and one tab stop that follows the focus or the pointer. Escape
 * belongs to the view, which knows what it should close.
 */
export function SelectionListPanel({
  containerRef,
  placement,
  reduceMotion,
  label,
  focusIndex = 0,
  pageKey = "",
  className,
  children,
}: SelectionListPanelProps) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const items = () =>
    Array.from(
      listRef.current?.querySelectorAll<HTMLElement>("[data-selection-item]:not(:disabled)") ?? []
    )

  // Written to the DOM rather than kept in state: which row is the current one
  // follows the focus, and that changes without this component rendering. The
  // mark is not left to `:focus`, which a window without the keyboard never has.
  const makeCurrent = (current: HTMLElement) => {
    for (const item of items()) {
      item.tabIndex = item === current ? 0 : -1
      item.toggleAttribute("data-current", item === current)
    }
  }
  // A row under a pointer that is not moving is not the one the user is on: the
  // menu opened there. So the pointer takes over when it moves, not by `:hover`.
  const followPointer = (event: React.PointerEvent) => {
    const item = (event.target as Element).closest<HTMLElement>("[data-selection-item]")
    if (!item || item.hasAttribute("data-current")) return
    item.focus({ preventScroll: true })
    makeCurrent(item)
  }

  // Land on the row the user came for, on opening and on every page after.
  const land = useStableCallback(() => {
    const rows = items()
    ;(rows[focusIndex] ?? rows[0])?.focus()
  })
  useEffect(() => land(), [land, pageKey])

  return (
    <div
      ref={(node) => {
        containerRef.current = node
      }}
    >
      <Surface asChild layer="overlay" radius="panel" elevation={SELECTION_ELEVATION}>
        <motion.div
          ref={listRef}
          role="menu"
          aria-label={label}
          aria-orientation="vertical"
          onKeyDown={(event) => void moveRovingFocus(event, items(), "vertical")}
          onFocus={(event) => makeCurrent(event.target)}
          onPointerMove={followPointer}
          initial={
            reduceMotion ? false : { opacity: 0, scale: 0.96, y: placement === "above" ? 6 : -6 }
          }
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
          transition={
            reduceMotion ? { duration: 0 } : { duration: MOBILE_DURATION.fast, ease: MOBILE_EASE }
          }
          style={{
            ...SELECTION_GLASS_TINT,
            transformOrigin: placement === "above" ? "bottom center" : "top center",
          }}
          className={cn(
            "selection-scroll pointer-events-auto flex max-h-72 w-max min-w-44 flex-col gap-px overflow-y-auto p-1",
            SELECTION_GLASS,
            className
          )}
        >
          {children}
        </motion.div>
      </Surface>
    </div>
  )
}

export interface SelectionListItemProps {
  label: string
  onClick: () => void
  /** For one of several values: whether it is the current one. */
  selected?: boolean
  /** Opens a further page instead of running something. */
  hasMenu?: boolean
  icon?: React.ReactNode
  /** What choosing this leads to, under the label. */
  description?: string
  /** Muted end-of-row text: the plugin that contributed the row, or its chord. */
  hint?: React.ReactNode
  /** Replaces the default trailing slot. */
  trailing?: React.ReactNode
}

/** One row. The only row style the toolbar's menus have. */
export function SelectionListItem({
  label,
  onClick,
  selected,
  hasMenu = false,
  icon,
  description,
  hint,
  trailing,
}: SelectionListItemProps) {
  const descriptionId = useId()
  return (
    <button
      type="button"
      role={selected === undefined ? "menuitem" : "menuitemradio"}
      data-selection-item=""
      aria-label={label}
      aria-checked={selected}
      aria-haspopup={hasMenu ? "menu" : undefined}
      aria-describedby={description ? descriptionId : undefined}
      tabIndex={-1}
      onClick={onClick}
      className={cn(
        "group flex w-full items-center gap-2 rounded-control px-2 py-1.5 text-left text-xs",
        "outline-none transition-colors",
        "data-[current]:bg-accent data-[current]:text-accent-foreground",
        selected && "font-medium"
      )}
    >
      {icon ? (
        <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground transition-colors group-data-[current]:text-foreground">
          {icon}
        </span>
      ) : null}
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2">{label}</span>
        {description ? (
          <span
            id={descriptionId}
            className="block text-[10px] font-normal leading-snug text-muted-foreground"
          >
            {description}
          </span>
        ) : null}
      </span>
      {hint ? (
        <span
          className="max-w-24 shrink-0 truncate text-[10px] text-muted-foreground"
          title={typeof hint === "string" ? hint : undefined}
        >
          {hint}
        </span>
      ) : null}
      {trailing}
    </button>
  )
}
