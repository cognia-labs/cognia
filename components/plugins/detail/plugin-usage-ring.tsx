"use client"

// A small progress ring for the plugin Data tab: the success rate in the KPI
// ribbon and each rate-limit bucket's spent share.
//
// Two circles in plain SVG rather than a Recharts radial chart: a ring this
// size has no axis, tooltip or animation to offer, and drawing a dozen of them
// through Recharts would mount a dozen ResizeObservers for two strokes each.
// Colour comes from the theme's status tokens, so it follows light and dark.

import { cn } from "@/lib/utils"

export type PluginUsageRingTone = "success" | "warning" | "destructive" | "muted"

const ARC_CLASS: Readonly<Record<PluginUsageRingTone, string>> = {
  success: "stroke-success",
  warning: "stroke-warning",
  destructive: "stroke-destructive",
  muted: "stroke-muted-foreground",
}

/** Tone for a share of a bucket spent: calm until it is mostly gone. */
export function utilizationTone(utilization: number): PluginUsageRingTone {
  if (utilization >= 0.8) return "destructive"
  if (utilization >= 0.55) return "warning"
  return "success"
}

/** Tone for a success rate: anything short of near-perfect is worth a look. */
export function successRateTone(rate: number): PluginUsageRingTone {
  if (rate >= 0.99) return "success"
  if (rate >= 0.9) return "warning"
  return "destructive"
}

export interface PluginUsageRingProps {
  /** Filled share, 0–1; clamped. */
  value: number
  tone: PluginUsageRingTone
  /** Outer size in px. */
  size?: number
  strokeWidth?: number
  /** Accessible name. Without one the ring is decorative and hidden. */
  label?: string
  className?: string
  testId?: string
}

export function PluginUsageRing({
  value,
  tone,
  size = 32,
  strokeWidth = 4,
  label,
  className,
  testId,
}: PluginUsageRingProps) {
  const clamped = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
  const radius = (size - strokeWidth) / 2
  const circumference = 2 * Math.PI * radius
  const filled = clamped * circumference
  const center = size / 2

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className={cn("shrink-0 -rotate-90", className)}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-testid={testId}
      data-tone={tone}
      data-value={clamped}
    >
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        strokeWidth={strokeWidth}
        className="stroke-muted"
      />
      {filled > 0 ? (
        <circle
          cx={center}
          cy={center}
          r={radius}
          fill="none"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={`${filled} ${circumference}`}
          className={ARC_CLASS[tone]}
          data-slot="ring-arc"
        />
      ) : null}
    </svg>
  )
}
