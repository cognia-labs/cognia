"use client"

/**
 * A grouped list of things to open or start.
 *
 * `ActionList` is one raised sheet whose rows meet at hairlines, and
 * `ActionSection` puts its name and its one section-level control on the line
 * above. Rows are drawn once, here, so a launcher page that lists servers,
 * artifacts and links keeps a single icon column, one height and one trailing
 * edge instead of a slightly different row per source.
 */

import type { ComponentProps, ReactNode } from "react"

import { Surface } from "@/components/surface/surface"
import { cn } from "@/lib/utils"

/** Hover, press and keyboard focus for a control that fills its cell. */
export const ACTION_CELL_CLASS =
  "outline-none transition-colors duration-150 hover:bg-accent/60 active:bg-accent focus-visible:bg-accent/60 focus-visible:inset-ring-2 focus-visible:inset-ring-ring/50 disabled:pointer-events-none disabled:opacity-60"

export function ActionSection({
  title,
  action,
  className,
  children,
  ...props
}: Omit<ComponentProps<"section">, "title" | "aria-label"> & {
  title: string
  /** One control that acts on the whole section. */
  action?: ReactNode
}) {
  return (
    <section
      aria-label={title}
      className={cn("flex min-w-0 flex-col gap-1.5", className)}
      {...props}
    >
      {/* Inset like a row: the name sits over the icon column. */}
      <div className="flex h-7 items-center justify-between gap-3 pl-3">
        <h3 className="min-w-0 truncate text-xs font-medium text-muted-foreground">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  )
}

export function ActionList({ className, ...props }: ComponentProps<"ul">) {
  return (
    <Surface asChild radius="panel" className="border">
      <ul className={cn("divide-y divide-border/60 overflow-hidden", className)} {...props} />
    </Surface>
  )
}

export function ActionRow({
  icon,
  label,
  description,
  meta,
  action,
  className,
  ...props
}: Omit<ComponentProps<"button">, "children"> & {
  icon: ReactNode
  label: ReactNode
  description?: ReactNode
  /** Quiet trailing text: a port, a state. */
  meta?: ReactNode
  /** A second control, drawn beside the row rather than inside it. */
  action?: ReactNode
}) {
  return (
    <li className="flex min-w-0 items-center">
      <button
        type="button"
        className={cn(
          "flex min-h-10 min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left",
          ACTION_CELL_CLASS,
          className
        )}
        {...props}
      >
        <span
          className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-4"
          aria-hidden
        >
          {icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm">{label}</span>
          {description ? (
            <span className="block truncate text-xs text-muted-foreground">{description}</span>
          ) : null}
        </span>
        {meta ? (
          <span className="max-w-[45%] shrink-0 truncate text-xs text-muted-foreground tabular-nums">
            {meta}
          </span>
        ) : null}
      </button>
      {action ? <span className="shrink-0 pr-2">{action}</span> : null}
    </li>
  )
}

/** A line that says something about the list instead of opening anything. */
export function ActionNote({
  tone = "muted",
  className,
  ...props
}: ComponentProps<"li"> & { tone?: "muted" | "destructive" }) {
  return (
    <li
      className={cn(
        "px-3 py-2.5 text-xs text-pretty",
        tone === "destructive" ? "text-destructive" : "text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}
