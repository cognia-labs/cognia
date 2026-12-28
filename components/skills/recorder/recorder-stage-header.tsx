"use client"

/**
 * The fixed five-step header.
 *
 * Stages are shown as progress, not as navigation: the user cannot jump to
 * "Save" before there is anything to save, and offering it would be a lie about
 * what the flow can do. Going back to review after generating, and forward
 * again to the draft, are normal things to want.
 */

import { useTranslations } from "next-intl"
import { Check } from "lucide-react"

import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { STAGES, type RecorderStage } from "@/lib/skills/recording/state-machine"

interface Props {
  current: RecorderStage
  /** The stage the recording itself is at, wherever the user is looking. */
  furthest: RecorderStage
  /** Stages there is something to see on right now. */
  selectable: readonly RecorderStage[]
  onSelect: (stage: RecorderStage) => void
}

export function RecorderStageHeader({ current, furthest, selectable, onSelect }: Props) {
  const t = useTranslations("skills.recorder")
  const currentIndex = STAGES.indexOf(current)
  const furthestIndex = STAGES.indexOf(furthest)

  return (
    <ol
      className="flex items-center gap-1 overflow-x-auto px-1 py-2"
      aria-label={t("stages.stepOf", {
        current: currentIndex + 1,
        total: STAGES.length,
      })}
    >
      {STAGES.map((stage, index) => {
        const isCurrent = stage === current
        const isDone = !isCurrent && index < furthestIndex
        const canSelect = !isCurrent && selectable.includes(stage)
        return (
          <li key={stage} className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!canSelect}
              onClick={() => onSelect(stage)}
              aria-current={isCurrent ? "step" : undefined}
              className={cn(
                "h-auto gap-1.5 px-2 py-1 text-xs",
                isCurrent && "bg-accent text-accent-foreground font-medium",
                (isDone || canSelect) && "text-muted-foreground hover:bg-accent/50",
                !isCurrent && !isDone && !canSelect && "text-muted-foreground/50",
                canSelect ? "cursor-pointer" : "cursor-default"
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "flex size-4 items-center justify-center rounded-full border text-[10px] leading-none",
                  isCurrent && "border-current",
                  isDone && "border-transparent bg-primary text-primary-foreground"
                )}
              >
                {isDone ? <Check className="size-2.5" /> : index + 1}
              </span>
              {t(`stages.${stage}`)}
            </Button>
            {index < STAGES.length - 1 ? (
              <span aria-hidden className="text-muted-foreground/30">
                /
              </span>
            ) : null}
          </li>
        )
      })}
    </ol>
  )
}
