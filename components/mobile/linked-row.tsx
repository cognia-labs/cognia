"use client"

import { useEffect, useRef, type ReactNode } from "react"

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

/** The same rows with the linked one moved to the front. */
export function linkedFirst<T>(rows: readonly T[], isLinked: (row: T) => boolean): T[] {
  return [...rows.filter(isLinked), ...rows.filter((row) => !isLinked(row))]
}
