"use client"

/**
 * The desktop's rich welcome overview (ADR-0270 amendment A3): the Glance
 * modules in a grid under the starters, and the summary after the date.
 *
 * The chat kernel cannot import Glance, so the desktop shell calls
 * `useWelcomeGlanceSlots` and passes both parts to the welcome through
 * `welcomeExtras`, the way the phone passes its Glance home. The overview
 * registers itself while mounted, which is what makes the snapshot build:
 * the welcome in minimal style, or no welcome at all, computes nothing.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { usePrefersReducedMotion } from "@/hooks/ui/use-media-query"
import { SlidersHorizontalIcon } from "lucide-react"

import { SectionHeading, type WelcomeSummaryPart } from "@/components/chat/empty-state"
import { Button } from "@/components/ui/button"
import { useWelcomeGlance, type UseWelcomeGlanceResult } from "@/hooks/glance/use-welcome-glance"

import { GlanceProvider } from "./glance-context"
import { GlanceStack } from "./glance-stack"
import { WelcomeGlanceEditorDialog } from "./welcome-glance-editor"

export interface WelcomeGlanceOverviewProps {
  glance: UseWelcomeGlanceResult
}

export function WelcomeGlanceOverview({ glance }: WelcomeGlanceOverviewProps) {
  const t = useTranslations("glance.welcome")
  const [editing, setEditing] = useState(false)
  const { register } = glance
  useEffect(() => register(), [register])

  return (
    <section aria-label={t("title")} data-glance-overview="" data-testid="welcome-glance">
      <SectionHeading
        label={t("title")}
        actions={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="gap-1 text-muted-foreground hover:text-foreground"
            onClick={() => setEditing(true)}
            data-testid="welcome-glance-customize"
          >
            <SlidersHorizontalIcon aria-hidden className="size-3.5" />
            {t("customize")}
          </Button>
        }
      />
      {glance.entries.length > 0 ? (
        <GlanceProvider value={glance.glance}>
          <GlanceStack entries={glance.entries} variant="grid" />
        </GlanceProvider>
      ) : (
        <p className="py-2 text-xs text-muted-foreground" data-testid="welcome-glance-quiet">
          {t("quiet")}
        </p>
      )}
      <WelcomeGlanceEditorDialog open={editing} onOpenChange={setEditing} glance={glance} />
    </section>
  )
}

/**
 * The fleet card of the overview closest to `origin` in the document: a split
 * view can draw two welcomes, and the summary belongs to the one it sits in.
 */
function nearestFleetCard(origin: HTMLElement): HTMLElement | null {
  for (let node: HTMLElement | null = origin; node; node = node.parentElement) {
    const card = node.querySelector<HTMLElement>("[data-glance-overview] [data-glance-entry=fleet]")
    if (card) return card
  }
  return null
}

export interface WelcomeGlanceSlots {
  /** The overview, for `welcomeExtras.overview`. */
  overview: ReactNode
  /** The summary after the date, for `welcomeExtras.summary`. */
  summary: readonly WelcomeSummaryPart[]
}

/**
 * The two parts the desktop shell hands the welcome. A summary part is a
 * button while the fleet card is in the grid, and brings that card into view;
 * with the card hidden or quiet, the line is plain text.
 */
export function useWelcomeGlanceSlots(): WelcomeGlanceSlots {
  const t = useTranslations("glance.welcome.summary")
  const reduce = usePrefersReducedMotion()
  const glance = useWelcomeGlance()

  const showFleet = useCallback(
    (origin: HTMLElement) => {
      const card = nearestFleetCard(origin)
      if (!card) return
      // Focus first: a focus call after a smooth scroll starts cancels the
      // scroll in Chromium, leaving the card where it was.
      card.focus({ preventScroll: true })
      card.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "nearest" })
    },
    [reduce]
  )

  const { summary, fleetShown } = glance
  const parts = useMemo<WelcomeSummaryPart[]>(() => {
    if (!summary) return []
    const onSelect = fleetShown ? showFleet : undefined
    const hint = fleetShown ? t("show") : undefined
    const out: WelcomeSummaryPart[] = []
    if (summary.needs > 0) {
      out.push({ id: "needs", label: t("needs", { count: summary.needs }), hint, onSelect })
    }
    if (summary.running > 0) {
      out.push({ id: "running", label: t("running", { count: summary.running }), hint, onSelect })
    }
    return out
  }, [summary, fleetShown, showFleet, t])

  const overview = useMemo(() => <WelcomeGlanceOverview glance={glance} />, [glance])

  return { overview, summary: parts }
}
