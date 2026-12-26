"use client"

/**
 * One source of the "Other tools" section: its name, how it is, and the one
 * step that helps when it has nothing new. The rest is behind the chip.
 */

import { useFormatter, useNow, useTranslations } from "next-intl"
import {
  ChevronDownIcon,
  LogInIcon,
  RefreshCwIcon,
  RouteIcon,
  Trash2Icon,
  WaypointsIcon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { SourceRemedy, SourceStatus } from "@/lib/devices/discovery-view"
import type { DiscoveryRead, DiscoverySource } from "@/lib/plugin/discovery/protocol"
import { cn } from "@/lib/utils"

export interface SourceChipProps {
  source: DiscoverySource
  status: SourceStatus
  hostName: string
  onRefresh: () => void
  onChooseAgain: () => void
  onSignIn: () => void
  onModelSettings: () => void
  onStart: (read: DiscoveryRead) => void
  onRemove: () => void
}

const DOT: Partial<Record<SourceStatus["code"], string>> = {
  read: "bg-success",
  partial: "bg-success",
  reading: "bg-muted-foreground/50 motion-safe:animate-pulse",
  "on-request": "bg-muted-foreground/50",
}

export function SourceChip({
  source,
  status,
  hostName,
  onRefresh,
  onChooseAgain,
  onSignIn,
  onModelSettings,
  onStart,
  onRemove,
}: SourceChipProps) {
  const t = useTranslations("devices.otherTools")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const statusText = status.minimumVersion
    ? t("status.unsupportedVersionKnown", { version: status.minimumVersion })
    : t(`status.${status.code}`, { host: hostName, plugin: source.pluginName })
  const remedies: Record<SourceRemedy, () => void> = {
    retry: onRefresh,
    "choose-again": onChooseAgain,
    confirm: onChooseAgain,
    "sign-in": onSignIn,
    "model-settings": onModelSettings,
  }
  const { remedy } = status
  const facts = [
    t("source.from", { plugin: source.pluginName }),
    status.toolVersion ? t("source.version", { version: status.toolVersion }) : null,
    source.isThisHost ? null : t("source.elsewhere", { host: hostName }),
    status.readAt
      ? // `now` moves once a minute, and the clock of the Host may be ahead.
        t("source.readAt", {
          when: format.relativeTime(status.readAt, Math.max(now.getTime(), status.readAt)),
        })
      : null,
    source.signInExpiresAtMs
      ? t("source.signInUntil", {
          when: format.dateTime(source.signInExpiresAtMs, { dateStyle: "medium" }),
        })
      : null,
  ].filter((fact) => fact !== null)

  return (
    <li className="flex max-w-full items-center gap-1" data-testid={`source-${source.endpointId}`}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="sm"
            variant="outline"
            className="h-auto min-h-8 max-w-full min-w-0 shrink py-1 font-normal pointer-coarse:min-h-11"
            aria-label={t("source.menu", { label: source.label, status: statusText })}
          >
            <span
              aria-hidden
              className={cn("size-2 shrink-0 rounded-full", DOT[status.code] ?? "bg-warning")}
            />
            <span className="min-w-0 truncate font-medium">{source.label}</span>
            <span
              className={cn(
                "min-w-0 truncate",
                remedy ? "text-warning-ink" : "text-muted-foreground"
              )}
            >
              {statusText}
            </span>
            <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-72 max-w-[calc(100vw-2rem)]">
          <DropdownMenuLabel className="space-y-1 font-normal">
            <span className="block font-mono text-xs break-all">{source.target}</span>
            {facts.map((fact) => (
              <span key={fact} className="block text-xs text-muted-foreground">
                {fact}
              </span>
            ))}
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {source.state === "ready" ? (
            <DropdownMenuItem onSelect={onRefresh}>
              <RefreshCwIcon aria-hidden />
              {t("source.refresh")}
            </DropdownMenuItem>
          ) : null}
          {source.state === "ready"
            ? source.reads
                .filter((read) => read.contactsOtherMachines)
                .map((read) => (
                  <DropdownMenuItem
                    key={`${read.sourceId}:${read.readId}`}
                    onSelect={() => onStart(read)}
                  >
                    <WaypointsIcon aria-hidden />
                    {t("source.contacts", { label: read.label })}
                  </DropdownMenuItem>
                ))
            : null}
          <DropdownMenuItem onSelect={onChooseAgain}>
            <RouteIcon aria-hidden />
            {t("source.chooseAgain")}
          </DropdownMenuItem>
          {source.kind === "mcp" ? (
            <DropdownMenuItem onSelect={onSignIn}>
              <LogInIcon aria-hidden />
              {t("source.signIn")}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={onRemove}>
            <Trash2Icon aria-hidden />
            {t("source.remove")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {remedy ? (
        <Button size="sm" variant="secondary" className="shrink-0" onClick={remedies[remedy]}>
          {t(`remedy.${remedy}`)}
        </Button>
      ) : null}
    </li>
  )
}
