"use client"

import type { ReactNode } from "react"
import { BracesIcon, CableIcon, GlobeIcon, HardDriveIcon, UnplugIcon } from "lucide-react"

import { BrandIcon } from "@/components/icons/brand-icon"
import { ConsoleSection, type ConsoleSectionProps } from "@/components/surface/console-section"
import type { ServiceEntry, ServiceEntryTone } from "@/hooks/external-services/use-service-entries"
import { cn } from "@/lib/utils"

const TONE_CHIP: Record<ServiceEntryTone, string> = {
  ready: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  attention: "bg-amber-500/10 text-amber-700 dark:text-amber-300",
  idle: "bg-muted text-muted-foreground",
}

export const TONE_DOT: Record<ServiceEntryTone, string> = {
  ready: "bg-emerald-500",
  attention: "bg-amber-500",
  idle: "bg-muted-foreground/40",
}

export function ServiceStatusChip({
  tone,
  children,
}: {
  tone: ServiceEntryTone
  children: string
}) {
  return (
    <span
      data-tone={tone}
      className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium", TONE_CHIP[tone])}
    >
      {children}
    </span>
  )
}

const GLYPHS = {
  service: CableIcon,
  api: BracesIcon,
  offer: BracesIcon,
  website: GlobeIcon,
  kept: HardDriveIcon,
  orphan: UnplugIcon,
} as const

/** The picture of an entry: the provider's mark, the plugin's own icon, or the kind's glyph. */
export function ServiceEntryIcon({ entry, large }: { entry: ServiceEntry; large?: boolean }) {
  if (entry.kind === "account")
    return (
      <BrandIcon
        id={entry.view.connection.providerId}
        label={entry.view.providerLabel}
        size={large ? 36 : 28}
        className="rounded-md"
      />
    )
  const Glyph = GLYPHS[entry.kind]
  return (
    <span
      aria-hidden
      className={cn(
        "grid shrink-0 place-items-center rounded-md bg-muted text-muted-foreground",
        large ? "size-9 text-lg [&_svg]:size-4.5" : "size-7 text-sm [&_svg]:size-3.5"
      )}
    >
      {entry.kind === "service" && entry.service.icon ? entry.service.icon : <Glyph />}
    </span>
  )
}

/** One entry on the right of the list: what it is, what to do next, and its sections. */
export function ServiceDetailFrame({
  entry,
  actions,
  children,
  testId,
}: {
  entry: ServiceEntry
  actions?: ReactNode
  children: ReactNode
  testId?: string
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid={testId}>
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2.5 border-b px-4 py-3">
        <div className="flex min-w-0 flex-1 basis-56 items-center gap-3">
          <ServiceEntryIcon entry={entry} large />
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="truncate text-sm font-semibold">{entry.name}</h2>
              {entry.status && (
                <ServiceStatusChip tone={entry.tone}>{entry.status}</ServiceStatusChip>
              )}
            </div>
            <p className="mt-0.5 truncate text-xs text-muted-foreground" title={entry.detail}>
              {entry.detail}
            </p>
          </div>
        </div>
        {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="@container/console-pane flex max-w-4xl flex-col gap-7 p-4">{children}</div>
      </div>
    </div>
  )
}

/** A chapter of the entry's record. */
export function ServiceSection(props: Omit<ConsoleSectionProps, "pane" | "variant" | "idPrefix">) {
  return <ConsoleSection {...props} variant="sheet" idPrefix="service-section" />
}

/** Why the entry is in its state, and what ends it. */
export function ServiceNote({
  tone = "idle",
  children,
}: {
  tone?: ServiceEntryTone
  children: ReactNode
}) {
  return (
    <div
      role="status"
      className={cn(
        "space-y-2 rounded-lg px-3 py-2.5 text-xs leading-relaxed",
        tone === "attention"
          ? "bg-amber-500/10 text-amber-800 dark:text-amber-200"
          : "bg-muted/60 text-muted-foreground"
      )}
    >
      {children}
    </div>
  )
}

export function ServiceError({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="rounded-lg bg-destructive/10 px-3 py-2.5 text-xs leading-relaxed text-destructive"
    >
      {children}
    </p>
  )
}
