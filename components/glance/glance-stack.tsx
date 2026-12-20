"use client"

/**
 * Render a glance layout: the visible entries, in order (ADR-0225 §2, §3):
 * one hairline-separated column, a column of cards, or a grid of cards.
 *
 * Every first-party module has a default renderer here except `quick`, whose
 * content is the host's own action list (the tray panel's actions on the
 * desktop, the layout's shortcuts on a phone). Each host passes its own
 * through `renderers`.
 *
 * A plugin entry renders through `GlancePluginModule` while its module is in
 * the snapshot's plugin catalogue, at the nearest size the module declares.
 * An entry whose plugin is off is skipped: the layout keeps it for when the
 * plugin comes back (ADR-0225 §6).
 */

import type { ComponentType, ReactElement } from "react"

import { Surface } from "@/components/surface/surface"
import { effectiveSize, effectiveSizeIn } from "@/lib/glance/registry"
import {
  isPluginEntryId,
  type GlanceLayoutEntry,
  type GlanceModuleId,
  type GlanceModuleSize,
} from "@cognia/plugin-contract/types/glance/layout"
import { cn } from "@/lib/utils"

import { useGlance } from "./glance-context"
import { GlanceUnavailableModule } from "./glance-primitives"
import { GlanceActivityModule } from "./modules/glance-activity-module"
import { GlanceAgendaModule } from "./modules/glance-agenda-module"
import { GlanceFleetModule } from "./modules/glance-fleet-module"
import { GlancePetModule } from "./modules/glance-pet-module"
import { GlancePluginModule } from "./modules/glance-plugin-module"
import { GlanceQuotaModule } from "./modules/glance-quota-module"
import { GlanceRecentsModule } from "./modules/glance-recents-module"
import { GlanceStartModule } from "./modules/glance-start-module"
import { GlanceUsageModule } from "./modules/glance-usage-module"

export type GlanceModuleRenderer = ComponentType<{ size: GlanceModuleSize }>

export const DEFAULT_GLANCE_RENDERERS: Partial<Record<GlanceModuleId, GlanceModuleRenderer>> = {
  fleet: GlanceFleetModule,
  usage: GlanceUsageModule,
  quota: GlanceQuotaModule,
  agenda: GlanceAgendaModule,
  activity: GlanceActivityModule,
  recents: GlanceRecentsModule,
  pet: GlancePetModule,
  start: GlanceStartModule,
}

export interface GlanceStackProps {
  entries: readonly GlanceLayoutEntry[]
  renderers?: Partial<Record<GlanceModuleId, GlanceModuleRenderer>>
  className?: string
  /**
   * `"list"` (default): one column, hairline-separated — a list to scan (the
   * tray panel, the Glance drawer). `"cards"`: each module on a soft card of
   * its own with air between them — a home screen to land on, where four
   * unrelated modules under one border read as one long form. `"grid"`: the
   * same cards in a grid that reflows with its own width (the desktop's rich
   * welcome, ADR-0270 amendment A3): one column when narrow, two once there
   * is room, an `expanded` module spanning both.
   */
  variant?: "list" | "cards" | "grid"
}

const CARD_CLASS =
  "overflow-hidden rounded-stage bg-foreground/[0.035] ring-1 ring-inset ring-border/50 empty:hidden"

export function GlanceStack({ entries, renderers, className, variant = "list" }: GlanceStackProps) {
  const { originOf, snapshot } = useGlance()
  const table = { ...DEFAULT_GLANCE_RENDERERS, ...renderers }
  const catalog = snapshot.plugins?.catalog ?? []
  const cards = variant !== "list"
  const grid = variant === "grid"
  /** The module's node and the size it renders at, or null when it draws nothing. */
  const renderEntry = (
    entry: GlanceLayoutEntry
  ): { node: ReactElement; size: GlanceModuleSize } | null => {
    const unavailable = originOf?.(entry.id)?.kind === "unavailable"
    if (isPluginEntryId(entry.id)) {
      const def = catalog.find((c) => c.id === entry.id)
      // A paired phone that never heard from its desktop knows the entry
      // but not the module yet: it says so rather than vanishing.
      if (unavailable) {
        return {
          node: <GlanceUnavailableModule key={entry.id} moduleId={entry.id} title={def?.title} />,
          size: entry.size,
        }
      }
      if (!def) return null
      const size = effectiveSizeIn(def.sizes, entry.size)
      return {
        node: <GlancePluginModule key={entry.id} entryId={entry.id} size={size} />,
        size,
      }
    }
    const Module = table[entry.id]
    if (!Module) return null
    // A paired phone whose desktop cannot supply this module says so in
    // place, rather than leaving the module "loading" forever.
    if (unavailable) {
      return {
        node: <GlanceUnavailableModule key={entry.id} moduleId={entry.id} />,
        size: entry.size,
      }
    }
    const size = effectiveSize(entry.id, entry.size)
    return { node: <Module key={entry.id} size={size} />, size }
  }

  const items = entries
    .filter((entry) => !entry.hidden)
    .map((entry) => {
      const rendered = renderEntry(entry)
      if (!rendered || !cards) return rendered?.node ?? null
      // `empty:hidden`: a module with nothing to say renders null, and its
      // card must not stay behind as an empty ring (nor hold a grid cell).
      // In the grid each card names its entry and takes focus when asked, so
      // a surface can bring one into view (the welcome's summary does).
      return (
        <Surface
          key={entry.id}
          className={cn(
            CARD_CLASS,
            grid && "outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            grid && rendered.size === "expanded" && "@lg:col-span-2"
          )}
          data-slot="glance-card"
          data-glance-entry={grid ? entry.id : undefined}
          tabIndex={grid ? -1 : undefined}
        >
          {rendered.node}
        </Surface>
      )
    })

  if (grid) {
    return (
      <div
        data-testid="glance-stack"
        data-variant={variant}
        className={cn("@container", className)}
      >
        {/* Dense flow: a two-column card after a lone one moves up beside
            nothing rather than leaving a hole, and the next lone card fills
            the gap. */}
        <div className="grid grid-flow-row-dense grid-cols-1 gap-2.5 @lg:grid-cols-2">{items}</div>
      </div>
    )
  }

  return (
    <div
      data-testid="glance-stack"
      data-variant={variant}
      className={cn("flex flex-col", cards ? "gap-2.5" : "divide-y divide-border", className)}
    >
      {items}
    </div>
  )
}
