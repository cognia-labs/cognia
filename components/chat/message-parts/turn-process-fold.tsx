"use client"

/**
 * The "Worked for 13m 8s ›" row a finished turn folds its process into.
 *
 * Which parts are process is decided by `foldTurnParts` (`lib/chat/turn-fold.ts`);
 * this is only the disclosure. Closed it is one muted line over a hairline
 * rule, so the conclusion under it reads as the answer. Open it shows the
 * turn's tool calls as plain rows: a tool group inside the fold drops its own
 * header (see {@link useInsideTurnFold}), because the fold already IS the
 * group, and a second "N tool calls ›" under "Worked for … ›" was one more
 * click between the reader and the call they wanted. The body mounts only
 * while open: a long turn's tool cards cost nothing until asked for.
 *
 * Open/closed is remembered per message (`lib/chat/disclosure-memory`), so a
 * fold the reader opened stays open when the virtualized list scrolls it out
 * of its window and back.
 *
 * A Host's folded turn draws the same row from the turn's activity
 * summary, before its detail is loaded: `onOpen` then fetches the turn, whose
 * messages bring their own folds, and `detail` names what the turn used.
 */

import { createContext, useContext, type ReactNode } from "react"
import { ChevronRightIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { ReadingCollapse } from "@/components/chat/motion/motion-reveal"
import { useRememberedDisclosure } from "@/hooks/chat/use-remembered-disclosure"
import { formatWorkedDuration, type TurnFold } from "@/lib/chat/turn-fold"
import { cn } from "@/lib/utils"

const TurnFoldContext = createContext(false)

/** True inside an open turn fold, where tool groups render their rows flat. */
export function useInsideTurnFold(): boolean {
  return useContext(TurnFoldContext)
}

export interface TurnProcessFoldProps {
  fold: Pick<TurnFold, "toolCount" | "failedCount" | "reasoningCount">
  /** Sealed turn duration (`metadata.run.durationMs`); absent on imported turns. */
  durationMs?: number
  /**
   * The turn is still being written: its settled steps fold here as they
   * settle, and the row counts them instead of claiming a duration.
   */
  live?: boolean
  /**
   * Where the reader's open/closed choice is remembered
   * (`disclosureKey(sessionId, messageId, "fold")`). Without one the choice is
   * local to this mount.
   */
  memoryKey?: string
  /** The folded parts, rendered only while open. */
  children?: ReactNode
  /**
   * The process is not here to open: the row asks for it instead (a Host turn
   * whose detail is not loaded) and stays closed.
   */
  onOpen?: () => void
  /** One muted line of what the process used, shown while closed. */
  detail?: string
}

export function TurnProcessFold({
  fold,
  durationMs,
  live = false,
  memoryKey,
  children,
  onOpen,
  detail,
}: TurnProcessFoldProps) {
  const t = useTranslations("chat.turnFold")
  const [remembered, setRemembered] = useRememberedDisclosure(onOpen ? null : (memoryKey ?? null))
  const open = onOpen ? false : (remembered ?? false)
  const steps = fold.toolCount + fold.reasoningCount
  const label = live
    ? t("working", { count: steps })
    : typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
      ? t("workedFor", { duration: formatWorkedDuration(durationMs) })
      : t("worked", { count: steps })

  return (
    <div
      className="not-prose mb-2 w-full"
      data-testid="turn-process-fold"
      data-open={open}
      data-live={live || undefined}
    >
      <button
        type="button"
        data-tool-row
        onClick={() => (onOpen ? onOpen() : setRemembered(!open))}
        aria-expanded={open}
        aria-label={open ? t("collapse", { label }) : t("expand", { label })}
        className="group -mx-1.5 flex w-fit max-w-full items-center gap-1.5 rounded-md px-1.5 py-[calc(--spacing(0.5)*var(--cs-pad,1))] text-left text-sm text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        data-testid="turn-process-fold-toggle"
      >
        <span className="min-w-0 truncate" data-testid="turn-process-fold-label">
          {label}
        </span>
        <ChevronRightIcon
          className={cn(
            "size-3.5 shrink-0 transition-transform duration-200 ease-[cubic-bezier(.215,.61,.355,1)]",
            open && "rotate-90"
          )}
          aria-hidden
        />
        {/* The closed row's only hint that something went wrong. Once open,
            every failed call says so on its own row, and repeating the tally
            above them just doubled it. */}
        {detail && !open ? (
          <span
            className="min-w-0 truncate text-xs text-muted-foreground/80"
            data-testid="turn-process-fold-detail"
          >
            {detail}
          </span>
        ) : null}
        {fold.failedCount > 0 && !open ? (
          <span
            className="shrink-0 text-[11px] font-medium text-destructive tabular-nums"
            data-testid="turn-process-fold-failed"
          >
            {t("failed", { count: fold.failedCount })}
          </span>
        ) : null}
      </button>
      {onOpen ? null : (
        <ReadingCollapse open={open}>
          <div className="pt-2" data-testid="turn-process-fold-body">
            <TurnFoldContext.Provider value>{children}</TurnFoldContext.Provider>
          </div>
        </ReadingCollapse>
      )}
    </div>
  )
}
