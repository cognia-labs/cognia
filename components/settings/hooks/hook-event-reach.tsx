"use client"

/**
 * HookEventReach — where a hook on the selected event takes effect (F08).
 *
 * The capability table (`protocol/agent-capabilities.json`, ADR-0040 D13)
 * says, for each of Cognia's runtimes and each external agent protocol, what
 * a hook on each event can change there: block, ask, rewrite, add context, or
 * only observe, and why it does nothing where it does not fire. This card
 * reads that table, so the panel never claims an agent runs a hook it cannot,
 * and no version or event list is maintained here by hand.
 */

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronDownIcon } from "lucide-react"
import type {
  HookEffect,
  HookEffectReasonKey,
  HookEventEffectCell,
} from "@cognia/agent-contracts/hook-effects"
import { Badge } from "@/components/ui/badge"
import { Card } from "@/components/ui/card"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { hookEntryPointRows } from "@/lib/ai/agent/external/capability/capability-manifest"
import type { HookEvent } from "@/lib/ai/agent/execution/hooks/types"
import { cn } from "@/lib/utils"

/** An event a row does not list has no seam there (the table's own rule). */
const NO_SEAM: HookEventEffectCell = { effects: [], reasonKey: "noSeam" }

/** Display order: the strongest effect first. */
const EFFECT_ORDER: readonly HookEffect[] = ["deny", "ask", "rewrite", "inject", "observe"]

export interface HookEventReachRow {
  id: string
  kind: "runtime" | "protocol"
  label?: string
  owner: "sdk" | "host" | "provider"
  cell: HookEventEffectCell
}

/** Each entry point's cell for `event`, Cognia's runtimes first. Pure. */
export function hookEventReach(event: HookEvent): HookEventReachRow[] {
  return hookEntryPointRows().map((row) => ({
    id: row.id,
    kind: row.kind,
    ...(row.label ? { label: row.label } : {}),
    owner: row.hooks.owner,
    cell: row.hooks.events[event] ?? NO_SEAM,
  }))
}

function sortedEffects(effects: readonly HookEffect[]): HookEffect[] {
  return EFFECT_ORDER.filter((effect) => effects.includes(effect))
}

export function HookEventReach({ event }: { event: HookEvent }) {
  const t = useTranslations("settings.hooks.reach")
  const [open, setOpen] = useState(false)
  const rows = useMemo(() => hookEventReach(event), [event])
  const firing = rows.filter((row) => row.cell.effects.length > 0).length
  const blocking = rows.filter((row) => row.cell.effects.includes("deny")).length

  return (
    <Card className="gap-2 p-3" data-testid="hook-event-reach">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger
          className="flex w-full items-center justify-between gap-2 text-left"
          data-testid="hook-event-reach-toggle"
          aria-label={t("toggle")}
        >
          <span className="min-w-0 space-y-0.5">
            <span className="block text-xs font-medium">{t("title")}</span>
            <span
              className="block text-[11px] text-muted-foreground"
              data-testid="hook-event-reach-summary"
            >
              {t("summary", { firing, total: rows.length, blocking })}
            </span>
          </span>
          <ChevronDownIcon
            className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")}
            aria-hidden
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-2">
          <p className="pb-2 text-[11px] text-muted-foreground">{t("description")}</p>
          <ul className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
            {rows.map((row) => {
              const effects = sortedEffects(row.cell.effects)
              const label = row.kind === "runtime" ? t(`runtimes.${row.id}`) : (row.label ?? row.id)
              return (
                <li
                  key={`${row.kind}:${row.id}`}
                  className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[11px]"
                  data-testid={`hook-event-reach-${row.id}`}
                  data-effects={effects.join(" ")}
                >
                  <span className="min-w-0 font-medium">{label}</span>
                  <span className="text-muted-foreground">{t(`owner.${row.owner}`)}</span>
                  <span className="flex flex-wrap gap-1">
                    {effects.length === 0 ? (
                      <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                        {t("none")}
                      </Badge>
                    ) : (
                      effects.map((effect) => (
                        <Badge
                          key={effect}
                          variant={effect === "observe" ? "outline" : "secondary"}
                          className="h-4 px-1.5 text-[10px]"
                        >
                          {t(`effects.${effect}`)}
                        </Badge>
                      ))
                    )}
                  </span>
                  {row.cell.reasonKey ? (
                    <span className="basis-full text-muted-foreground">
                      {t(`reasons.${row.cell.reasonKey satisfies HookEffectReasonKey}`)}
                    </span>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  )
}
