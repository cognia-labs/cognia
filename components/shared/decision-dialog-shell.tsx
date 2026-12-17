"use client"

/**
 * Shared 3-zone visual shell & semantic building blocks for Cognia's approval,
 * consent, security-escalation, and confirmation surfaces.
 *
 * Lives in the `shared` foundation layer (`scripts/gates/module-ownership.json`)
 * so every subsystem — chat, external-agent, team gates, plugins, automation,
 * outbound, host-consent, scheduler, account-sync, desktop — can share one
 * coherent visual language without cross-module coupling.
 *
 * All status treatments use Cognia's semantic CSS tokens (`--warning`,
 * `--warning-ink`, `--destructive`, `--info`, `--info-ink`, `--success`,
 * `--success-ink`) so they adapt to dark mode, custom themes, and style packs.
 */

import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

export type DecisionTone = "warning" | "danger" | "info" | "success" | "neutral"

const ICON_TONE_CLASSES: Record<DecisionTone, string> = {
  warning: "bg-warning/15 text-warning-ink",
  danger: "bg-destructive/12 text-destructive",
  info: "bg-info/14 text-info-ink",
  success: "bg-success/14 text-success-ink",
  neutral: "bg-muted text-foreground",
}

const PILL_TONE_CLASSES: Record<DecisionTone, string> = {
  warning: "bg-warning/15 text-warning-ink",
  danger: "bg-destructive/12 text-destructive",
  info: "bg-info/14 text-info-ink",
  success: "bg-success/14 text-success-ink",
  neutral: "bg-muted text-muted-foreground",
}

const CALLOUT_TONE_CLASSES: Record<Exclude<DecisionTone, "neutral" | "success">, string> = {
  warning: "bg-warning/15 text-warning-ink",
  danger: "bg-destructive/12 text-destructive",
  info: "bg-info/12 text-info-ink",
}

/**
 * Standard 3-zone modal content class for `<DialogContent>` and
 * `<AlertDialogContent>`: bounded height (`max-h-[calc(100dvh-2rem)]`),
 * zero outer padding so the header, scrollable body, and tonal footer own
 * their exact edges cleanly.
 */
export const DECISION_DIALOG_CONTENT_CLASS =
  "flex max-h-[calc(100dvh-2rem)] w-full max-w-[calc(100vw-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"

export function DecisionIconBadge({
  tone = "neutral",
  size = "default",
  className,
  children,
}: {
  tone?: DecisionTone
  size?: "default" | "sm"
  className?: string
  children: ReactNode
}) {
  return (
    <div
      data-slot="decision-icon-badge"
      data-tone={tone}
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center [&_svg]:shrink-0",
        size === "sm"
          ? "size-8 rounded-lg [&_svg]:size-4"
          : "size-9 rounded-[10px] [&_svg]:size-[18px]",
        ICON_TONE_CLASSES[tone],
        className
      )}
    >
      {children}
    </div>
  )
}

export function DecisionPill({
  tone = "neutral",
  mono = false,
  className,
  title,
  children,
  "data-testid": testId,
}: {
  tone?: DecisionTone
  mono?: boolean
  className?: string
  title?: string
  children: ReactNode
  "data-testid"?: string
}) {
  return (
    <span
      data-slot="decision-pill"
      data-tone={tone}
      data-testid={testId}
      title={title}
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[11px] leading-tight font-medium",
        mono && "break-all font-mono text-[10.5px]",
        PILL_TONE_CLASSES[tone],
        className
      )}
    >
      {children}
    </span>
  )
}

export function DecisionDialogHeader({
  icon,
  tone = "neutral",
  badge,
  meta,
  className,
  children,
}: {
  icon?: ReactNode
  tone?: DecisionTone
  /** Optional status/risk/queue pill aligned to the top-right of the title row. */
  badge?: ReactNode
  /** Optional secondary pill row (source, raw tool id, scope id, fingerprint). */
  meta?: ReactNode
  className?: string
  /** Typically `<DialogTitle>` + optional `<DialogDescription>` (or AlertDialog twins). */
  children: ReactNode
}) {
  return (
    <div
      data-slot="decision-dialog-header"
      className={cn("flex shrink-0 items-start gap-3 px-5 pt-[18px] pb-3.5 text-left", className)}
    >
      {icon ? <DecisionIconBadge tone={tone}>{icon}</DecisionIconBadge> : null}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">{children}</div>
          {badge ? <div className="shrink-0 pt-0.5">{badge}</div> : null}
        </div>
        {meta ? <div className="flex flex-wrap items-center gap-1.5 pt-1">{meta}</div> : null}
      </div>
    </div>
  )
}

export function DecisionDialogBody({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  return (
    <div
      data-slot="decision-dialog-body"
      className={cn("min-h-0 flex-1 space-y-3 overflow-y-auto px-5 pb-4 text-sm", className)}
    >
      {children}
    </div>
  )
}

export function DecisionDialogFooter({
  leading,
  className,
  children,
}: {
  /** Quiet left-aligned secondary control (e.g. "Later", "View Run", shortcut hint). */
  leading?: ReactNode
  className?: string
  /** Primary & secondary decision actions (right-aligned from `sm` up). */
  children: ReactNode
}) {
  return (
    <div
      data-slot="decision-dialog-footer"
      className={cn(
        "flex shrink-0 flex-col-reverse gap-2 bg-muted/65 px-5 py-3 sm:flex-row sm:items-center sm:justify-between",
        className
      )}
    >
      {leading ? <div className="flex flex-wrap items-center gap-1.5">{leading}</div> : null}
      <div className="flex flex-col-reverse gap-2 sm:ml-auto sm:flex-row sm:flex-wrap sm:items-center sm:justify-end">
        {children}
      </div>
    </div>
  )
}

export function DecisionSurfaceBox({
  label,
  action,
  className,
  children,
  "data-testid": testId,
}: {
  label?: ReactNode
  action?: ReactNode
  className?: string
  children: ReactNode
  "data-testid"?: string
}) {
  return (
    <div
      data-slot="decision-surface-box"
      data-testid={testId}
      className={cn("min-w-0 overflow-hidden rounded-lg bg-muted/70", className)}
    >
      {label || action ? (
        <div className="flex items-center justify-between gap-2 border-b border-border/80 px-3 py-1.5">
          <span className="min-w-0 truncate text-[11px] font-semibold text-muted-foreground">
            {label}
          </span>
          {action ? <div className="shrink-0">{action}</div> : null}
        </div>
      ) : null}
      {children}
    </div>
  )
}

export function DecisionKeyValueList({
  className,
  children,
}: {
  className?: string
  children: ReactNode
}) {
  return (
    <dl
      data-slot="decision-kv-list"
      className={cn("divide-y divide-border/70 px-3 py-1", className)}
    >
      {children}
    </dl>
  )
}

export function DecisionKeyValueRow({
  label,
  value,
  mono = true,
  tone,
  valueTestId,
}: {
  label: ReactNode
  value: ReactNode
  mono?: boolean
  tone?: "danger" | "warning"
  valueTestId?: string
}) {
  return (
    <div className="grid grid-cols-1 gap-0.5 py-1.5 text-xs sm:grid-cols-[minmax(88px,auto)_1fr] sm:items-baseline sm:gap-3">
      <dt className="font-mono text-[11px] text-muted-foreground">{label}</dt>
      <dd
        data-testid={valueTestId}
        className={cn(
          "min-w-0 break-all",
          mono ? "font-mono text-[11.5px]" : "font-sans text-xs",
          tone === "danger" && "text-destructive",
          tone === "warning" && "text-warning-ink"
        )}
      >
        {value}
      </dd>
    </div>
  )
}

export function DecisionCallout({
  tone = "warning",
  icon,
  role,
  className,
  children,
  "data-testid": testId,
}: {
  tone?: "warning" | "danger" | "info"
  icon?: ReactNode
  role?: "alert" | "status"
  className?: string
  children: ReactNode
  "data-testid"?: string
}) {
  return (
    <div
      data-slot="decision-callout"
      data-tone={tone}
      data-testid={testId}
      role={role}
      className={cn(
        "flex items-start gap-2 rounded-lg px-3 py-2 text-xs leading-relaxed",
        CALLOUT_TONE_CLASSES[tone],
        className
      )}
    >
      {icon ? <span className="mt-0.5 shrink-0 [&_svg]:size-3.5">{icon}</span> : null}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  )
}
