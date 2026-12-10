"use client"

/**
 * Which ledger record the Conversation changes tab shows (ADR-0267): the
 * latest turn, an earlier one, a run no turn record names (a teammate's, a
 * scheduled task's), or the whole conversation's net change.
 *
 * Git scopes are not offered here; they are the Source Control tab's.
 */

import { useTranslations } from "next-intl"
import { ChevronDownIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { TurnReviewOption } from "@/hooks/git/use-session-turn-reviews"
import type { SessionLedgerRun } from "@/hooks/task-workspace/use-session-ledger-runs"
import { cn } from "@/lib/utils"
import type { ConversationChangesSource } from "@/types/review"

/** A stable key per source, so the menu can be one radio group. */
export function changesSourceKey(source: ConversationChangesSource): string {
  return source.kind === "conversation" ? "conversation" : `run:${source.runId}`
}

/** The source a turn option stands for. */
export function turnSource(turn: TurnReviewOption): ConversationChangesSource {
  return {
    kind: "turn",
    runId: turn.runId,
    ...(turn.origin ? { origin: turn.origin } : {}),
    ...(turn.runs?.length ? { runs: turn.runs } : {}),
  }
}

/** The source a ledger run no turn record names stands for. */
export function runSource(entry: SessionLedgerRun): ConversationChangesSource {
  return {
    kind: "turn",
    runId: entry.run.runId,
    ...(entry.origin ? { origin: entry.origin } : {}),
  }
}

/**
 * Ledger runs no turn record covers: a turn names its run, or each of its
 * runs when it spans several roots.
 */
export function runsWithoutTurn(
  runs: readonly SessionLedgerRun[],
  turns: readonly TurnReviewOption[]
): SessionLedgerRun[] {
  const covered = new Set(
    turns.flatMap((turn) => [turn.runId, ...(turn.runs ?? []).map((run) => run.runId)])
  )
  return runs.filter((entry) => !covered.has(entry.run.runId))
}

/**
 * What the tab opens on when nothing chose a source: the latest turn, else the
 * latest run, else the whole conversation (which then says it is empty).
 */
export function defaultChangesSource(
  turns: readonly TurnReviewOption[],
  runs: readonly SessionLedgerRun[]
): ConversationChangesSource {
  if (turns[0]) return turnSource(turns[0])
  const latest = runs.at(-1)
  return latest ? runSource(latest) : { kind: "conversation" }
}

export interface ConversationChangesSourcePickerProps {
  value: ConversationChangesSource
  onChange: (next: ConversationChangesSource) => void
  turns: readonly TurnReviewOption[]
  otherRuns: readonly SessionLedgerRun[]
  density?: "compact" | "touch"
}

export function ConversationChangesSourcePicker({
  value,
  onChange,
  turns,
  otherRuns,
  density = "compact",
}: ConversationChangesSourcePickerProps) {
  const t = useTranslations("artifacts.workspace.changes.source")
  const latest = turns[0] ?? null
  const touch = density === "touch"
  const item = cn("gap-2", touch && "min-h-11")
  const valueKey = changesSourceKey(value)

  const turnLabel = (turn: TurnReviewOption) =>
    turn.prompt
      ? t("turnWithPrompt", { ordinal: turn.ordinal, prompt: turn.prompt })
      : t("turn", { ordinal: turn.ordinal })
  const runLabel = (entry: SessionLedgerRun) =>
    t("run", {
      agent: entry.run.agentId,
      time: new Date(entry.run.createdAt).toLocaleString(),
    })

  const label = (() => {
    if (value.kind === "conversation") return t("conversation")
    if (latest && latest.runId === value.runId) return t("latestTurn")
    const turn = turns.find((candidate) => candidate.runId === value.runId)
    if (turn) return t("turn", { ordinal: turn.ordinal })
    const run = otherRuns.find((entry) => entry.run.runId === value.runId)
    return run ? runLabel(run) : t("aRun")
  })()

  const pick = (next: ConversationChangesSource) => {
    if (changesSourceKey(next) !== valueKey) onChange(next)
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(
            "gap-1 rounded-full bg-muted/50 px-3 font-medium",
            touch ? "h-10" : "h-7 text-xs"
          )}
          aria-label={t("label", { source: label })}
          data-testid="changes-source-trigger"
        >
          <span className="max-w-[16rem] truncate">{label}</span>
          <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72" data-testid="changes-source-menu">
        <DropdownMenuRadioGroup value={valueKey}>
          <DropdownMenuRadioItem
            value={latest ? changesSourceKey(turnSource(latest)) : "run:"}
            className={item}
            disabled={!latest}
            data-testid="changes-source-latest"
            onSelect={() => latest && pick(turnSource(latest))}
          >
            {t("latestTurn")}
            {latest ? null : (
              <span className="ml-auto pl-3 text-xs text-muted-foreground">{t("noTurns")}</span>
            )}
          </DropdownMenuRadioItem>
          {turns.length > 1 ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger className={item} data-testid="changes-source-turns">
                {t("earlierTurns")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 w-72 overflow-y-auto">
                {turns.map((turn) => (
                  <DropdownMenuRadioItem
                    key={turn.runId}
                    value={changesSourceKey(turnSource(turn))}
                    className={cn(item, "flex-col items-start gap-0.5")}
                    data-testid={`changes-source-turn-${turn.ordinal}`}
                    onSelect={() => pick(turnSource(turn))}
                  >
                    <span className="w-full truncate">{turnLabel(turn)}</span>
                    <span className="text-[11px] text-muted-foreground">
                      {t("turnStats", { files: turn.files })}{" "}
                      <span className="text-success-ink">+{turn.added}</span>{" "}
                      <span className="text-destructive">−{turn.removed}</span>
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
          {otherRuns.length > 0 ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger className={item} data-testid="changes-source-runs">
                {t("otherRuns")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 w-72 overflow-y-auto">
                {[...otherRuns].reverse().map((entry) => (
                  <DropdownMenuRadioItem
                    key={entry.run.runId}
                    value={changesSourceKey(runSource(entry))}
                    className={cn(item, "flex-col items-start gap-0.5")}
                    data-testid={`changes-source-run-${entry.run.runId}`}
                    onSelect={() => pick(runSource(entry))}
                  >
                    <span className="w-full truncate">{runLabel(entry)}</span>
                    <span className="w-full truncate font-mono text-[11px] text-muted-foreground">
                      {entry.task.workspaceRoot}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuRadioItem
            value="conversation"
            className={item}
            data-testid="changes-source-conversation"
            onSelect={() => pick({ kind: "conversation" })}
          >
            {t("conversation")}
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
