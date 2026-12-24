"use client"

/**
 * Where a run's tokens went (ADR-0278): by kind of work, member, task and
 * model. Each list splits the same total, so the run can be read whichever way
 * the question is asked. Only the present is known call by call.
 */

import { useFormatter, useTranslations } from "next-intl"

import { Progress } from "@/components/ui/progress"
import type { RunCallTotals } from "@/lib/db/run-model-calls"
import { formatTokens } from "@/lib/observability/format-utils"
import { cn } from "@/lib/utils"
import type { AtlasSelection, AtlasViewProps } from "./atlas-view"

/** Where a limit starts to matter, as the Squad's own warning has it by default. */
const NEAR = 0.8
/** Rows a list opens with; a long run has more tasks than the panel can use. */
const SHOWN = 8

interface UsageRow extends RunCallTotals {
  key: string
  name: string
  select?: AtlasSelection
}

export function AtlasUsageDetail({
  atlas,
  frame,
  text,
  onSelect,
}: Pick<AtlasViewProps, "atlas" | "frame" | "text" | "onSelect">) {
  const t = useTranslations("runAtlas.usage")
  const format = useFormatter()
  const { calls, run } = atlas.source
  if (!calls) return null
  const used = Math.max(calls.tokens, run.tokens)
  const filled = run.maxTokens ? used / run.maxTokens : undefined
  const lists: { key: "phases" | "members" | "tasks" | "models"; rows: UsageRow[] }[] = [
    {
      key: "phases",
      rows: calls.phases.map((entry) => ({
        ...entry,
        key: entry.phase,
        name: t(`phase.${entry.phase}`),
      })),
    },
    {
      key: "members",
      rows: calls.members.map((entry) => ({
        ...entry,
        key: entry.memberId,
        name: text.member(entry.memberId),
        select: { kind: "member", id: entry.memberId },
      })),
    },
    {
      key: "tasks",
      // A panel's own steps have ids too, but only the plan's tasks have names.
      rows: calls.tasks
        .filter((entry) => frame.tasks.some((task) => task.id === entry.taskId))
        .map((entry) => ({
          ...entry,
          key: entry.taskId,
          name: text.task(entry.taskId),
          select: { kind: "task", id: entry.taskId },
        })),
    },
    {
      key: "models",
      rows: calls.models.map((entry) => ({ ...entry, key: entry.model, name: entry.model })),
    },
  ]
  return (
    <>
      <div className="space-y-1.5 text-xs">
        <p className="text-base font-medium tabular-nums">
          {run.maxTokens
            ? t("ofLimit", { used: formatTokens(used), limit: formatTokens(run.maxTokens) })
            : t("used", { used: formatTokens(used) })}
        </p>
        {filled !== undefined && (
          <Progress
            value={Math.min(100, filled * 100)}
            aria-label={t("limitLabel")}
            className="h-1.5"
            indicatorClassName={cn(
              filled >= 1 ? "bg-destructive" : filled >= NEAR && "bg-warning-ink"
            )}
          />
        )}
        {filled !== undefined && filled >= NEAR && (
          <p role="status" className="text-warning-ink">
            {t(filled >= 1 ? "limitReached" : "limitNear")}
          </p>
        )}
        <p className="text-muted-foreground tabular-nums">
          {t(calls.wholeTurns > 0 ? "callsAtLeast" : "calls", { count: calls.calls })}
          {run.costUsd !== undefined &&
            ` · ${format.number(run.costUsd, {
              style: "currency",
              currency: "USD",
              maximumFractionDigits: 4,
            })}`}
        </p>
        {calls.cacheRead + calls.cacheWritten > 0 && (
          <p className="text-muted-foreground tabular-nums">
            {t("cache", {
              read: formatTokens(calls.cacheRead),
              written: formatTokens(calls.cacheWritten),
            })}
          </p>
        )}
        {calls.unmeasured > 0 && (
          <p className="text-muted-foreground">{t("unmeasured", { count: calls.unmeasured })}</p>
        )}
        {used > calls.tokens && (
          <p className="text-muted-foreground tabular-nums">
            {t("unrecorded", { tokens: formatTokens(used - calls.tokens) })}
          </p>
        )}
        {!frame.live && <p className="text-muted-foreground">{t("present")}</p>}
      </div>
      {lists.map(
        ({ key, rows }) =>
          rows.length > 0 && (
            <UsageList key={key} title={t(key)} rows={rows} total={used} onSelect={onSelect} />
          )
      )}
    </>
  )
}

function UsageList({
  title,
  rows,
  total,
  onSelect,
}: {
  title: string
  rows: readonly UsageRow[]
  total: number
  onSelect: AtlasViewProps["onSelect"]
}) {
  const t = useTranslations("runAtlas.usage")
  const format = useFormatter()
  const rest = rows.slice(SHOWN)
  return (
    <div className="space-y-1.5">
      <h5 className="text-xs font-medium text-muted-foreground">{title}</h5>
      <ul className="space-y-1.5 text-xs">
        {rows.slice(0, SHOWN).map((row) => {
          const share = total > 0 ? Math.min(1, row.tokens / total) : 0
          const { select } = row
          const line = (
            <>
              <span className="flex items-baseline justify-between gap-2">
                <span className="min-w-0 truncate" title={row.name}>
                  {row.name}
                </span>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  {t("rowTokens", {
                    tokens: formatTokens(row.tokens),
                    share: format.number(share, { style: "percent" }),
                  })}
                </span>
              </span>
              <span className="mt-1 block h-1 overflow-hidden rounded-pill bg-muted" aria-hidden>
                <span
                  className="block h-full rounded-pill bg-primary"
                  style={{ width: `${share * 100}%` }}
                />
              </span>
            </>
          )
          return (
            <li key={row.key}>
              {select ? (
                <button
                  type="button"
                  onClick={() => onSelect(select)}
                  className="block w-full rounded-sm text-left outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {line}
                </button>
              ) : (
                line
              )}
            </li>
          )
        })}
        {rest.length > 0 && (
          <li className="text-muted-foreground tabular-nums">
            {t("rest", {
              count: rest.length,
              tokens: formatTokens(rest.reduce((sum, row) => sum + row.tokens, 0)),
            })}
          </li>
        )}
      </ul>
    </div>
  )
}
