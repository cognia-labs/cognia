"use client"

import { useEffect, useRef, type ReactNode } from "react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

/** Brings the row a link named into view, once, and marks it. */
export function LinkedRow({
  linked,
  className,
  children,
}: {
  linked: boolean
  className?: string
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (linked) ref.current?.scrollIntoView({ block: "center" })
  }, [linked])
  return (
    <div
      ref={ref}
      aria-current={linked || undefined}
      className={cn("rounded-xl", linked && "ring-2 ring-primary", className)}
    >
      {children}
    </div>
  )
}

/** What became of the row a link named, when the list does not have it. */
export function LinkedNotice({
  text,
  retry,
}: {
  text: string
  /** Offered when the list could not be read, so nobody can say. */
  retry?: { label: string; onRetry: () => unknown }
}) {
  return (
    <div
      role="status"
      className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
    >
      {text}
      {retry ? (
        <Button type="button" variant="outline" size="sm" onClick={() => void retry.onRetry()}>
          {retry.label}
        </Button>
      ) : null}
    </div>
  )
}

/** The same rows with the linked one moved to the front. */
export function linkedFirst<T>(rows: readonly T[], isLinked: (row: T) => boolean): T[] {
  return [...rows.filter(isLinked), ...rows.filter((row) => !isLinked(row))]
}
