"use client"

import { useEffect, useRef } from "react"

import { Surface } from "@/components/surface/surface"
import { cn } from "@/lib/utils"
import { SELECTION_ELEVATION, SELECTION_GLASS, SELECTION_SHEET_TINT } from "./selection-surface"
import type { SelectionToolbarGeometryHandles } from "./use-selection-toolbar-geometry"

const CARD_MAX_WIDTH = 520
const CARD_MAX_HEIGHT = 520
/** How much of the screen a card may take before it scrolls instead. */
const MAX_SCREEN_SHARE = 0.7

/**
 * The largest a card may get. Measured against the screen, never the viewport:
 * the window is sized from the card, so a card sized from the window shrinks
 * itself until its own buttons are cut off.
 */
export function selectionCardBounds(screen: Pick<Screen, "availWidth" | "availHeight">): {
  width: number
  maxHeight: number
} {
  return {
    width: Math.round(Math.min(CARD_MAX_WIDTH, screen.availWidth * 0.92)),
    maxHeight: Math.round(Math.min(CARD_MAX_HEIGHT, screen.availHeight * MAX_SCREEN_SHARE)),
  }
}

export interface SelectionCardProps {
  geometry: SelectionToolbarGeometryHandles
  role?: "dialog" | "alertdialog"
  label: string
  className?: string
  children: React.ReactNode
}

/**
 * A card shown in place of the button row, for something that is read rather
 * than clicked. It takes the focus as it opens: the user asked for it, and the
 * element marked `data-card-focus` is the safe thing to press.
 */
export function SelectionCard({
  geometry,
  role = "dialog",
  label,
  className,
  children,
}: SelectionCardProps) {
  const { shellRef, capsuleRef } = geometry
  const cardRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    cardRef.current?.querySelector<HTMLElement>("[data-card-focus]")?.focus()
  }, [])
  const { width, maxHeight } = selectionCardBounds(window.screen)
  return (
    // `shrink-0`: until the window has grown to fit, it is smaller than this.
    <div ref={shellRef} className="flex w-max shrink-0 flex-col items-center">
      <div ref={capsuleRef}>
        <Surface asChild layer="overlay" radius="stage" elevation={SELECTION_ELEVATION}>
          <section
            ref={cardRef}
            role={role}
            aria-label={label}
            style={{ ...SELECTION_SHEET_TINT, maxWidth: width, maxHeight }}
            className={cn(
              "pointer-events-auto flex flex-col gap-3 overflow-hidden p-3",
              SELECTION_GLASS,
              className
            )}
          >
            {children}
          </section>
        </Surface>
      </div>
    </div>
  )
}
