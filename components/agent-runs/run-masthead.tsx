"use client"

/** Which run this is, how it stands and what can be done to it, over its tabs. */

import Link from "next/link"
import { useFormatter, useNow, useTranslations } from "next-intl"

import { runKindLabelKey } from "@/lib/execution/cockpit-model"
import type { UnifiedExecutionRow } from "@/lib/execution/monitor-model"
import { formatDuration } from "@/lib/scheduler/format-utils"
import { ExecutionStatusPill } from "./agent-run-status-pill"
import { RunKindTile } from "./run-kind-tile"

export interface RunMastheadProps {
  row: UnifiedExecutionRow
  links: readonly { href: string; label: string }[]
  /** The verbs the run accepts now. */
  controls?: React.ReactNode
}

export function RunMasthead({ row, links, controls }: RunMastheadProps) {
  const t = useTranslations("agentRuns")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  return (
    <header className="@container/run-masthead" data-testid="run-masthead">
      <div className="flex flex-col gap-3 @2xl/run-masthead:flex-row @2xl/run-masthead:items-start @2xl/run-masthead:justify-between">
        <div className="flex min-w-0 items-start gap-2.5">
          <RunKindTile row={row} className="size-10" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="min-w-0 text-base font-semibold break-words">{row.label}</h2>
              <ExecutionStatusPill status={row.status} className="text-[10px]" />
            </div>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
              <span>
                {t(`kind.${runKindLabelKey(row)}`)}
                {" · "}
                {format.relativeTime(new Date(row.startedAt), now)}
                {row.endedAt === undefined
                  ? ""
                  : ` · ${formatDuration(row.endedAt - row.startedAt)}`}
              </span>
              {links.map(({ href, label }) => (
                <span key={href} className="contents">
                  <span aria-hidden="true">·</span>
                  <Link href={href} className="hover:text-foreground hover:underline">
                    {label}
                  </Link>
                </span>
              ))}
            </p>
          </div>
        </div>
        {controls}
      </div>
    </header>
  )
}
