"use client"

// The progress card of a cascade or panel run still in flight (ADR-0188,
// D7/D23). A fusion answer is shown only once it is verified, so while the run
// works this card, pinned above the composer, says which phase it is in, how
// many model calls it made and what it has spent against its cap; it expands
// into the same details the finished answer's run card shows. Stopping uses
// the composer's own stop button. Renders nothing when no fusion run is in
// flight in the conversation, which is always the case while Router + Fusion
// chat is off.

import { AlertCircle, CheckCircle2, X } from "lucide-react"
import { Surface } from "@/components/surface/surface"
import { Spinner } from "@/components/ui/spinner"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  useFusionCollab,
  useFusionCollabStore,
  type FusionCollabRoleUsage,
  type FusionCollabSessionEntry,
} from "@/stores/chat/fusion-collab-store"
import { useFusionProgress } from "@/stores/chat/fusion-progress-store"

import { formatMicrousd, FusionRunDetails, useFusionPhaseText } from "./fusion-run-details"

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

function CollabStatusStrip({
  sessionId,
  entry,
}: {
  sessionId: string
  entry: FusionCollabSessionEntry
}) {
  const t = useTranslations("routerFusion.collab")
  const clear = useFusionCollabStore((state) => state.clear)
  const modeTitle = entry.mode === "plan_execute" ? t("modePlanExecute") : t("modeAdvisor")
  const statusLabel = !entry.active
    ? entry.terminalState === "failed"
      ? t("statusFailed")
      : entry.terminalState === "aborted"
        ? t("statusAborted")
        : t("settled")
    : entry.activeRole === "advisor"
      ? t("roleAdvisor")
      : entry.phase === "plan"
        ? t("phasePlan")
        : t("phaseExecute")

  const reasonText =
    entry.requestedScopeExpansion.length > 0
      ? `${t("reasonScopeExpansion")}: ${entry.requestedScopeExpansion.join(", ")}`
      : entry.lastReason === "handback_step_cap"
        ? t("reasonHandbackStepCap")
        : entry.lastReason === "handback_active"
          ? t("reasonHandbackActive")
          : entry.lastReason === "handoff"
            ? t("reasonHandoff")
            : null

  const roleRows: Array<{
    key: "planner" | "executor" | "advisor"
    label: string
    usage: FusionCollabRoleUsage
  }> = []
  if (entry.roleUsage.planner && entry.roleUsage.planner.calls > 0) {
    roleRows.push({ key: "planner", label: t("rolePlanner"), usage: entry.roleUsage.planner })
  }
  if (entry.roleUsage.executor && entry.roleUsage.executor.calls > 0) {
    roleRows.push({ key: "executor", label: t("roleExecutor"), usage: entry.roleUsage.executor })
  }
  if (entry.roleUsage.advisor && entry.roleUsage.advisor.calls > 0) {
    roleRows.push({ key: "advisor", label: t("roleAdvisorLabel"), usage: entry.roleUsage.advisor })
  }

  return (
    <Surface
      role="status"
      aria-live="polite"
      data-testid="router-fusion-collab-strip"
      data-mode={entry.mode}
      data-active={entry.active ? "true" : "false"}
      className="mb-2 flex items-center gap-2 rounded-md border border-transparent bg-muted/70 px-3 py-1.5 text-xs"
    >
      {entry.active ? (
        <Spinner className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      ) : entry.terminalState === "completed" ? (
        <CheckCircle2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      ) : (
        <AlertCircle className="size-3.5 shrink-0 text-warning" aria-hidden />
      )}
      <div className="min-w-0 flex-1">
        <p className="truncate">
          <span className="font-medium">{modeTitle}</span>
          <span className="text-muted-foreground"> · {statusLabel}</span>
        </p>
        <p className="truncate text-[11px] text-muted-foreground">
          {entry.mode === "advisor"
            ? t("consultations", {
                used: entry.consultationsUsed,
                max: entry.maxConsultations,
              })
            : (reasonText ?? t("handoffs", { count: entry.handoffCount }))}
        </p>
      </div>
      {roleRows.length > 0 ? (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="router-fusion-collab-usage-trigger"
              className="h-6 shrink-0 px-2 text-[11px]"
            >
              {t("detailsTrigger")}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="w-80 space-y-2 p-3 text-xs"
            data-testid="router-fusion-collab-usage-details"
          >
            <div className="space-y-1.5">
              {roleRows.map(({ key, label, usage }) => (
                <div key={key} className="rounded bg-muted/60 px-2 py-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{label}</span>
                    <span className="text-[11px] text-muted-foreground tabular-nums">
                      {t("callsCount", { count: usage.calls })}
                    </span>
                  </div>
                  {usage.model ? (
                    <p className="truncate text-[11px] text-muted-foreground">
                      {usage.providerId ? `${usage.providerId} / ${usage.model}` : usage.model}
                    </p>
                  ) : null}
                  <p className="text-[11px] text-muted-foreground tabular-nums">
                    {t("tokensInOut", {
                      input: formatCompactTokens(usage.inputTokens),
                      output: formatCompactTokens(usage.outputTokens),
                    })}
                    {usage.cacheReadTokens > 0
                      ? ` · ${t("cacheRead", { tokens: formatCompactTokens(usage.cacheReadTokens) })}`
                      : ""}
                  </p>
                  {usage.missingUsageCalls > 0 ? (
                    <p className="text-[11px] text-warning tabular-nums">
                      {t("missingUsage", { count: usage.missingUsageCalls })}
                    </p>
                  ) : null}
                </div>
              ))}
            </div>
            {entry.allowedPaths.length > 0 ? (
              <div className="border-t pt-1.5">
                <p className="font-medium text-[11px]">{t("allowedScope")}</p>
                <p className="truncate text-[11px] text-muted-foreground">
                  {entry.allowedPaths.join(", ")}
                </p>
              </div>
            ) : null}
          </PopoverContent>
        </Popover>
      ) : null}
      {!entry.active ? (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("dismissAria")}
          data-testid="router-fusion-collab-dismiss"
          className="size-6 shrink-0"
          onClick={() => clear(sessionId)}
        >
          <X className="size-3.5" aria-hidden />
        </Button>
      ) : null}
    </Surface>
  )
}

export function RouterFusionProgressCard({ sessionId }: { sessionId: string | null | undefined }) {
  const t = useTranslations("routerFusion.progress")
  const phaseText = useFusionPhaseText()
  const entry = useFusionProgress(sessionId)
  const collabEntry = useFusionCollab(sessionId)
  if (!entry) {
    if (collabEntry && sessionId) {
      return <CollabStatusStrip sessionId={sessionId} entry={collabEntry} />
    }
    return null
  }
  const { summary } = entry
  const latest = summary?.timeline.phases.at(-1)
  const phase = latest ? phaseText(latest.phase, latest.step) : t("starting")
  const title = entry.mode === "panel" ? t("runningPanel") : t("runningCascade")

  return (
    <Surface
      role="status"
      aria-live="polite"
      data-testid="router-fusion-progress"
      className="mb-2 flex items-center gap-2 rounded-md border border-transparent bg-muted/70 px-3 py-1.5 text-xs"
    >
      <Spinner className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="truncate">
          <span className="font-medium">{title}</span>
          <span className="text-muted-foreground"> · {phase}</span>
        </p>
        <p className="truncate text-[11px] text-muted-foreground">{t("buffered")}</p>
      </div>
      <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
        {summary ? `${t("calls", { count: summary.modelCalls })} · ` : null}
        {t("spent", {
          spent: formatMicrousd(summary?.spentMicrousd ?? 0),
          cap: formatMicrousd(summary?.capMicrousd ?? entry.capMicrousd),
        })}
      </span>
      {summary ? (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="router-fusion-progress-details-trigger"
              className="h-6 shrink-0 px-2 text-[11px]"
            >
              {t("details")}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="end"
            className="w-80 p-3 text-xs"
            data-testid="router-fusion-progress-details"
          >
            <FusionRunDetails summary={summary} />
          </PopoverContent>
        </Popover>
      ) : null}
    </Surface>
  )
}
