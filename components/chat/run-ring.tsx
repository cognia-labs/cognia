/**
 * The ring that marks a conversation's live state: the one status mark of the
 * left side, on a list row, on the collapsed list's stand-ins in the rail, and
 * wherever else a conversation is listed.
 *
 * Each state has its own shape as well as its own colour, so none of them
 * depends on telling hues apart (DESIGN.md): a turning arc is running, a
 * dashed ring is waiting for the person, a broken ring failed. Reduced motion
 * stops the turn and leaves the open arc.
 *
 * Decorative by default. A caller whose ring is the only thing that says the
 * state passes `label`, which makes it a named image.
 */

import type { ComponentProps } from "react"

import { cn } from "@/lib/utils"

export type RunRingState = "running" | "waiting" | "failed"

const RADIUS = 5.4

const ARC: Record<RunRingState, { className: string; dash: string }> = {
  running: { className: "text-info", dash: "14 30" },
  waiting: { className: "text-warning-ink", dash: "3 4" },
  failed: { className: "text-destructive", dash: "24 9" },
}

export interface RunRingProps extends Omit<ComponentProps<"svg">, "children"> {
  state: RunRingState
  /** Names the ring for screen readers; omitted, it is decorative. */
  label?: string
  /** Stroke in the ring's own 14-unit box: thinner for a ring drawn large. */
  strokeWidth?: number
}

export function RunRing({ state, label, strokeWidth = 2.2, className, ...rest }: RunRingProps) {
  const arc = ARC[state]
  return (
    <svg
      viewBox="0 0 14 14"
      fill="none"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-run-ring={state}
      className={cn(
        "size-3.5 shrink-0",
        arc.className,
        state === "running" && "animate-spin [animation-duration:1.3s] motion-reduce:animate-none",
        className
      )}
      {...rest}
    >
      <circle cx="7" cy="7" r={RADIUS} strokeWidth={strokeWidth} className="stroke-foreground/10" />
      <circle
        cx="7"
        cy="7"
        r={RADIUS}
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap={state === "waiting" ? "butt" : "round"}
        strokeDasharray={arc.dash}
      />
    </svg>
  )
}
