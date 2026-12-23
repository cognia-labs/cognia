"use client"

/**
 * A task the computer reports but this page cannot answer: a conversation, a
 * run, a squad, a scheduled task. It leads to the phone page that can. One that
 * no phone page has (a plan or budget gate) says so instead of offering a tap
 * that goes nowhere.
 */

import Link from "next/link"
import { useFormatter, useTranslations } from "next-intl"
import { ChevronRightIcon } from "lucide-react"

import {
  GlanceFleetStateDot,
  GlanceFleetStateTag,
} from "@/components/glance/modules/glance-fleet-module"
import { useNowTicker } from "@/hooks/fleet/use-now-ticker"
import { mobileTaskPage } from "@/lib/glance/owner-routes"
import type { GlanceFleetRow } from "@/lib/glance/snapshot"

export function MobileFleetElsewhereRow({ row }: { row: GlanceFleetRow }) {
  const t = useTranslations("mobile.fleet.elsewhere")
  const format = useFormatter()
  const now = useNowTicker()
  const target = mobileTaskPage(row.id)
  const age = format.relativeTime(new Date(row.waitingSince ?? row.updatedAt), now)
  const body = (
    <>
      <GlanceFleetStateDot state={row.state} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{row.title}</span>
        <span className="block truncate text-xs text-muted-foreground">
          {`${age} · ${target ? t(`page.${target.page}`) : t("onComputer")}`}
        </span>
      </span>
      <GlanceFleetStateTag state={row.state} />
    </>
  )
  const className = "flex min-h-11 w-full items-center gap-2.5 px-3 py-2 text-left"
  if (!target) {
    return (
      <div className={className} data-testid={`mobile-fleet-elsewhere-${row.id}`}>
        {body}
      </div>
    )
  }
  return (
    <Link
      href={target.href}
      aria-label={t("open", { title: row.title })}
      className={`${className} transition-colors hover:bg-muted`}
      data-testid={`mobile-fleet-elsewhere-${row.id}`}
    >
      {body}
      <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </Link>
  )
}
