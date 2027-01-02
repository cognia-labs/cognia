"use client"

import type { ReactNode } from "react"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { cn } from "@/lib/utils"

export interface SegmentedOption<T extends string> {
  value: T
  label: string
  /** Accessible name when the visible label is not enough on its own. */
  ariaLabel?: string
  description?: string
  icon?: ReactNode
}

interface SegmentedControlProps<T extends string> {
  /** `null` while the things it sets disagree, so that none is marked. */
  value: T | null
  onValueChange: (value: T) => void
  options: SegmentedOption<T>[]
  /**
   * `inline` — horizontal pills, label only (compact selectors like search type).
   * `cards` — responsive grid where each item stacks an optional icon, label and
   * description (richer choices like search depth, safety level, verify mode).
   * `track` — one grey track with the choice raised on it, for switching what the
   * controls next to it act on.
   * `chips` — bare pills, for a filter over the list below it.
   */
  variant?: "inline" | "cards" | "track" | "chips"
  disabled?: boolean
  className?: string
  "aria-label"?: string
}

const QUIET_STYLES = {
  track: {
    group: "gap-0.5 rounded-md bg-muted p-0.5",
    item: "h-7 rounded-sm px-2.5 pointer-coarse:h-10 data-[state=on]:bg-card data-[state=on]:shadow-xs dark:data-[state=on]:bg-foreground/10",
  },
  chips: {
    group: "gap-0.5",
    item: "h-7 rounded-pill px-2.5 pointer-coarse:h-10 pointer-coarse:px-3.5 data-[state=on]:bg-accent data-[state=on]:text-accent-foreground",
  },
} as const

/**
 * SegmentedControl — one choice out of a few, for the settings pages.
 * Wraps the shared `ToggleGroup` (radio semantics via `type="single"`).
 */
export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  variant = "inline",
  disabled,
  className,
  "aria-label": ariaLabel,
}: SegmentedControlProps<T>) {
  // Radix single toggle-groups emit "" when the active item is re-clicked.
  // Ignore that so the control always keeps a value (true radio behaviour).
  const handleChange = (next: string) => {
    if (!next) return
    onValueChange(next as T)
  }

  if (variant === "cards") {
    return (
      <ToggleGroup
        type="single"
        value={value ?? ""}
        onValueChange={handleChange}
        disabled={disabled}
        variant="outline"
        spacing={2}
        aria-label={ariaLabel}
        className={cn("grid w-full grid-cols-2 gap-2 sm:grid-cols-3", className)}
      >
        {options.map((opt) => (
          <ToggleGroupItem
            key={opt.value}
            value={opt.value}
            variant="outline"
            aria-label={opt.label}
            className={cn(
              "flex h-auto min-h-16 w-auto flex-col items-center justify-center gap-1 whitespace-normal rounded-lg px-3 py-2.5 text-center",
              "data-[state=on]:border-primary data-[state=on]:bg-primary/5 data-[state=on]:text-primary"
            )}
          >
            {opt.icon}
            <span className="text-xs font-medium">{opt.label}</span>
            {opt.description && (
              <span className="text-[10px] font-normal text-muted-foreground">
                {opt.description}
              </span>
            )}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    )
  }

  if (variant === "track" || variant === "chips") {
    const styles = QUIET_STYLES[variant]
    return (
      <ToggleGroup
        type="single"
        value={value ?? ""}
        onValueChange={handleChange}
        disabled={disabled}
        spacing={1}
        aria-label={ariaLabel}
        className={cn("max-w-full", styles.group, className)}
      >
        {options.map((opt) => (
          <ToggleGroupItem
            key={opt.value}
            value={opt.value}
            aria-label={opt.ariaLabel}
            className={cn(
              "min-w-0 gap-1.5 text-[13px] font-normal text-muted-foreground hover:bg-transparent hover:text-foreground",
              "data-[state=on]:font-medium data-[state=on]:text-foreground [&_svg:not([class*='size-'])]:size-3.5",
              styles.item
            )}
          >
            {opt.icon}
            <span className="truncate">{opt.label}</span>
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    )
  }

  return (
    <ToggleGroup
      type="single"
      value={value ?? ""}
      onValueChange={handleChange}
      disabled={disabled}
      variant="outline"
      spacing={2}
      aria-label={ariaLabel}
      className={cn("flex flex-wrap", className)}
    >
      {options.map((opt) => (
        <ToggleGroupItem
          key={opt.value}
          value={opt.value}
          variant="outline"
          className={cn(
            "gap-1.5 rounded-md text-xs font-medium",
            "data-[state=on]:border-primary data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"
          )}
        >
          {opt.icon}
          {opt.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}
