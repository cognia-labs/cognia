"use client"

/**
 * Where a run is answered and spoken to: at the foot of its pane, as in a
 * chat. The masthead over the tabs says what the run is and holds what controls
 * it (pause, stop); everything a person has to decide or wants to say is here.
 *
 * It stays in view on every tab. A question used to stand between the
 * masthead and the tabs, where it pushed the run's own content down and
 * scrolled away with it.
 */

import type { Ref } from "react"
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { DecisionPill } from "@/components/shared/decision-dialog-shell"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface RunDockProps {
  ref?: Ref<HTMLDivElement>
  /** The open questions, each framed by itself. */
  questions?: readonly { id: string; title: string; content: React.ReactNode }[]
  collapsed?: boolean
  onCollapsed?: (collapsed: boolean) => void
  /** What became of the last answer or instruction. */
  receipt?: React.ReactNode
  /** The box that speaks to the running members. */
  composer?: React.ReactNode
}

export function RunDock({
  ref,
  questions = [],
  collapsed = false,
  onCollapsed,
  receipt,
  composer,
}: RunDockProps) {
  const t = useTranslations("agentRuns")
  if (questions.length === 0 && !receipt && !composer) return null
  const asks = questions.length > 0
  return (
    <div className="sticky bottom-0 z-20 -mx-4 mt-auto bg-gradient-to-t from-background from-85% to-transparent px-4 pt-4 pb-3">
      <div
        ref={ref}
        tabIndex={-1}
        role="region"
        aria-label={t(asks ? "dock.question" : "dock.label")}
        className="relative mx-auto w-full max-w-4xl overflow-hidden rounded-xl border bg-popover shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="run-dock"
      >
        {asks && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-expanded={!collapsed}
            onClick={() => onCollapsed?.(!collapsed)}
            className={cn(
              "absolute right-2 z-10 text-muted-foreground",
              collapsed ? "top-1" : "top-2.5"
            )}
          >
            {t(collapsed ? "dock.expand" : "dock.collapse")}
            {collapsed ? (
              <ChevronUpIcon className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronDownIcon className="size-3.5" aria-hidden="true" />
            )}
          </Button>
        )}
        <div className="divide-y">
          {asks && collapsed && (
            <div className="flex items-center gap-2 bg-warning/12 py-2 pr-24 pl-3.5 text-xs">
              <DecisionPill tone="warning" className="shrink-0 whitespace-nowrap">
                {t("needsYou")}
              </DecisionPill>
              <span className="min-w-0 truncate font-medium">{questions[0].title}</span>
              {questions.length > 1 && (
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {t("dock.more", { count: questions.length - 1 })}
                </span>
              )}
            </div>
          )}
          {/* Hidden, not unmounted: what was already typed into an answer stays. */}
          {asks && (
            <div hidden={collapsed} className="max-h-[56vh] divide-y overflow-y-auto">
              {questions.map(({ id, content }) => (
                <div key={id}>{content}</div>
              ))}
            </div>
          )}
          {receipt && <div className="px-3.5 py-2 text-xs">{receipt}</div>}
          {composer}
        </div>
      </div>
    </div>
  )
}
