"use client"

import type { ReactNode } from "react"
import type { LucideIcon } from "lucide-react"

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { cn } from "@/lib/utils"

export interface AboutCardProps {
  /** Leading glyph rendered inside the tinted plate. */
  icon: LucideIcon
  title: string
  /** Optional trailing header slot (status badge, inline action). */
  action?: ReactNode
  testid?: string
  className?: string
  contentClassName?: string
  children: ReactNode
}

/**
 * Shared chrome for every About Bento card: a rounded elevated tile matching
 * `AboutHero`, with a tinted header rail and evenly padded body.
 *
 * Opts out of `[data-settings-panel]` flattening (G12) so the Bento tiles keep
 * rounded borders, `--card-shadow`, `gap-0`, `py-0`, and matching header/body
 * horizontal padding inside both `SettingsShell` and mobile `/me/about`.
 */
export function AboutCard({
  icon: Icon,
  title,
  action,
  testid,
  className,
  contentClassName,
  children,
}: AboutCardProps) {
  return (
    <Card
      data-testid={testid}
      data-about-bento-card=""
      className={cn(
        "h-full gap-0 overflow-hidden rounded-xl py-0 transition-colors duration-200 hover:border-foreground/15",
        "[[data-settings-panel]_&]:gap-0 [[data-settings-panel]_&]:rounded-xl [[data-settings-panel]_&]:border [[data-settings-panel]_&]:border-transparent [[data-settings-panel]_&]:py-0 [[data-settings-panel]_&]:shadow-(--card-shadow) [[data-settings-panel]_&]:last:border-b [[data-settings-panel]_&]:hover:border-foreground/15",
        className
      )}
    >
      <CardHeader
        className="flex flex-row items-center gap-3 border-b bg-muted/40 px-4 py-3 sm:px-5 [.border-b]:pb-3 [[data-settings-panel]_&]:gap-3 [[data-settings-panel]_&]:px-4 sm:[[data-settings-panel]_&]:px-5"
        data-testid={testid ? `${testid}-header` : undefined}
      >
        <span
          aria-hidden
          className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-transparent bg-card shadow-(--card-shadow) text-muted-foreground"
        >
          <Icon className="size-4" />
        </span>
        <CardTitle className="min-w-0 flex-1 truncate text-sm font-semibold tracking-tight">
          {title}
        </CardTitle>
        {action ? <span className="shrink-0">{action}</span> : null}
      </CardHeader>
      <CardContent
        className={cn(
          "flex-1 px-4 py-4 sm:px-5 [[data-settings-panel]_&]:px-4 sm:[[data-settings-panel]_&]:px-5",
          contentClassName
        )}
      >
        {children}
      </CardContent>
    </Card>
  )
}
