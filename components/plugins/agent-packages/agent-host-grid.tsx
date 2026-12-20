"use client"

// The six agent hosts as one filter (ADR-0271 §8): every card says whether the
// host is on this machine, how many packages it declares and what Cognia can
// do with them. Pi is the only host Cognia manages; the other five are read.

import type { ReactNode } from "react"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import type { AgentHostSummary } from "@/lib/pi-packages/hosts/summary"
import type { AgentHost } from "@/lib/pi-packages/hosts/types"
import { cn } from "@/lib/utils"

export type AgentHostFilter = AgentHost | "all"

export interface AgentHostGridProps {
  summaries: readonly AgentHostSummary[]
  value: AgentHostFilter
  onChange: (value: AgentHostFilter) => void
}

const STATUS_DOT: Record<AgentHostSummary["status"], string> = {
  ok: "bg-emerald-500",
  "not-installed": "bg-muted-foreground/40",
  unparseable: "bg-destructive",
  "desktop-required": "bg-muted-foreground/40",
  failed: "bg-destructive",
}

function HostCard({
  pressed,
  onClick,
  children,
  testId,
}: {
  pressed: boolean
  onClick: () => void
  children: ReactNode
  testId: string
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      data-testid={testId}
      className={cn(
        "flex min-w-0 flex-col gap-1 rounded-lg border bg-card p-2.5 text-left text-card-foreground transition-colors",
        "hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        pressed && "border-primary bg-primary/5"
      )}
    >
      {children}
    </button>
  )
}

export function AgentHostGrid({ summaries, value, onChange }: AgentHostGridProps) {
  const t = useTranslations("plugins.agentPackages.center")
  const total = summaries.reduce((sum, summary) => sum + summary.packageCount, 0)
  const detected = summaries.filter((summary) => summary.detected).length

  return (
    <div
      role="group"
      aria-label={t("hostFilterLabel")}
      className="grid grid-cols-2 gap-2 @lg:grid-cols-4 @4xl:grid-cols-7"
      data-testid="agent-host-grid"
    >
      <HostCard pressed={value === "all"} onClick={() => onChange("all")} testId="agent-host-all">
        <span className="flex items-center justify-between gap-2">
          <span className="truncate text-sm font-semibold">{t("hosts.all")}</span>
          <Badge variant="secondary" className="tabular-nums">
            {total}
          </Badge>
        </span>
        <span className="truncate text-[11px] text-muted-foreground">
          {t("detectedCount", { detected, total: summaries.length })}
        </span>
      </HostCard>
      {summaries.map((summary) => {
        const detail =
          summary.status === "ok"
            ? [summary.version, summary.manifestKind].filter(Boolean).join(" · ") ||
              t("status.ok")
            : t(`status.${summary.status}`)
        return (
          <HostCard
            key={summary.host}
            pressed={value === summary.host}
            onClick={() => onChange(summary.host)}
            testId={`agent-host-${summary.host}`}
          >
            <span className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5">
                <span
                  aria-hidden
                  className={cn("size-2 shrink-0 rounded-full", STATUS_DOT[summary.status])}
                />
                <span className="truncate text-sm font-semibold">
                  {t(`hosts.${summary.host}`)}
                </span>
              </span>
              <Badge variant="outline" className="tabular-nums">
                {summary.packageCount}
              </Badge>
            </span>
            <span
              className={cn(
                "truncate font-mono text-[11px] text-muted-foreground",
                (summary.status === "unparseable" || summary.status === "failed") &&
                  "text-destructive"
              )}
            >
              {detail}
            </span>
            <span className="sr-only">
              {t(summary.managed ? "managedSummary" : "readOnlySummary", {
                count: summary.packageCount,
              })}
            </span>
          </HostCard>
        )
      })}
    </div>
  )
}
