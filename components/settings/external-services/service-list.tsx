"use client"

import type { Ref } from "react"
import { useTranslations } from "next-intl"
import { SearchIcon } from "lucide-react"

import { SegmentedControl } from "@/components/settings/common/segmented-control"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  SERVICE_ENTRY_GROUPS,
  type ServiceEntry,
} from "@/hooks/external-services/use-service-entries"
import { cn } from "@/lib/utils"
import { ServiceEntryIcon, TONE_DOT } from "./service-detail-frame"

export type ServiceFilter = "all" | "attention"

/** The entries a search and a filter leave, in their order. */
export function visibleServiceEntries(
  entries: readonly ServiceEntry[],
  query: string,
  filter: ServiceFilter
): ServiceEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return entries.filter((entry) => {
    if (filter === "attention" && entry.tone !== "attention") return false
    const text = `${entry.name} ${entry.detail} ${entry.status}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
}

/** The list on the left: search, what waits for the person, and the entries by kind. */
export function ServiceList({
  entries,
  visible,
  activeId,
  query,
  filter,
  className,
  ref,
  onQuery,
  onFilter,
  onSelect,
}: {
  entries: readonly ServiceEntry[]
  visible: readonly ServiceEntry[]
  activeId?: string
  query: string
  filter: ServiceFilter
  className?: string
  ref?: Ref<HTMLElement>
  onQuery: (query: string) => void
  onFilter: (filter: ServiceFilter) => void
  onSelect: (entry: ServiceEntry) => void
}) {
  const t = useTranslations("settings.externalServices.list")
  const attention = entries.filter((entry) => entry.tone === "attention").length
  return (
    <Surface
      as="aside"
      ref={ref}
      aria-label={t("label")}
      className={cn(
        "flex min-h-0 flex-col overflow-hidden rounded-lg border border-transparent bg-muted/50",
        className
      )}
    >
      <div className="shrink-0 space-y-2 p-2.5 pb-1.5">
        <div className="relative">
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            placeholder={t("search")}
            aria-label={t("search")}
            className="h-8 pl-8 text-xs"
          />
        </div>
        {(attention > 0 || filter === "attention") && (
          <SegmentedControl
            variant="chips"
            value={filter}
            onValueChange={onFilter}
            aria-label={t("filter")}
            options={[
              { value: "all", label: t("all", { count: entries.length }) },
              { value: "attention", label: t("attention", { count: attention }) },
            ]}
          />
        )}
      </div>
      <nav
        aria-label={t("label")}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2.5 pt-1.5"
      >
        {SERVICE_ENTRY_GROUPS.map((group) => {
          const rows = visible.filter((entry) => entry.group === group)
          if (rows.length === 0) return null
          return (
            <section key={group} aria-labelledby={`services-${group}`}>
              <h3
                id={`services-${group}`}
                className="flex items-center gap-1.5 px-2 pb-1 text-[11px] font-medium text-muted-foreground"
              >
                {t(`group.${group}`)}
                <span className="tabular-nums opacity-70">{rows.length}</span>
              </h3>
              <ul className="space-y-0.5">
                {rows.map((entry) => (
                  <li key={entry.id}>
                    <ServiceListRow
                      entry={entry}
                      active={entry.id === activeId}
                      onSelect={() => onSelect(entry)}
                    />
                  </li>
                ))}
              </ul>
            </section>
          )
        })}
        {visible.length === 0 && (
          <p className="px-2 py-6 text-center text-xs text-muted-foreground">{t("none")}</p>
        )}
      </nav>
    </Surface>
  )
}

function ServiceListRow({
  entry,
  active,
  onSelect,
}: {
  entry: ServiceEntry
  active: boolean
  onSelect: () => void
}) {
  return (
    <Button
      variant="ghost"
      onClick={onSelect}
      aria-current={active ? "true" : undefined}
      data-entry={entry.id}
      data-testid={`service-entry-${entry.id}`}
      data-tone={entry.tone}
      className={cn(
        "h-auto w-full min-w-0 justify-start gap-2.5 rounded-md px-2 py-1.5 text-left font-normal pointer-coarse:py-2.5",
        active ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"
      )}
    >
      <ServiceEntryIcon entry={entry} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{entry.name}</span>
        <span className="block truncate text-[11px] text-muted-foreground">{entry.detail}</span>
      </span>
      {entry.status && (
        <span className="flex max-w-[45%] shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
          <span
            aria-hidden
            className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[entry.tone])}
          />
          <span className="truncate">{entry.status}</span>
        </span>
      )}
    </Button>
  )
}
