"use client"

/**
 * A-vs-B(-vs-N) run comparison grid. The user picks 2+ runs; we load each
 * run's per-case verdicts (`evalRunCaseResults`), fold them with
 * {@link buildComparison}, and render a rows(cases)×cols(runs) grid coloured by
 * pass@1 with regression cells ringed and a pass@1 delta vs the baseline run.
 */

import { useEffect, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { cn } from "@/lib/utils"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import { listCaseResults, type EvalRunCaseRow } from "@/lib/db/eval-run-cases"
import { Button } from "@/components/ui/button"
import { buildComparison, defaultComparisonRuns, sameComparisonPlan } from "@/lib/ai/eval/compare"
import type { EvalRunRow } from "@/lib/db/eval-runs"

export interface RunComparisonViewProps {
  /** Candidate runs to compare (e.g. the dataset's recent runs). */
  runs: EvalRunRow[]
  /** Optional caseId → input text for the row labels. */
  inputsByCase?: Record<string, string>
  inputDigests?: Record<string, string>
}

export function RunComparisonView({
  runs,
  inputsByCase = {},
  inputDigests,
}: RunComparisonViewProps) {
  const t = useTranslations("eval")
  const repair = useTranslations("evalRepair")
  // Keep an explicit baseline until the operator resets the selection.
  const [override, setOverride] = useState<string[] | null>(null)
  const [resultsByRun, setResultsByRun] = useState<Record<string, EvalRunCaseRow[]>>({})

  const selected = useMemo(
    () =>
      override
        ? override.filter((id) => runs.some((run) => run.runId === id))
        : defaultComparisonRuns(runs),
    [override, runs]
  )

  // Which selection `resultsByRun` describes. While it lags `selected`, the
  // grid is still loading — it used to render "no per-case results recorded",
  // which reads as a finished, empty answer.
  const [loadedFor, setLoadedFor] = useState<string | null>(null)
  const selectionKey = selected.join("|")
  const loading = selected.length >= 2 && loadedFor !== selectionKey

  useEffect(() => {
    let cancelled = false
    void Promise.all(selected.map((id) => listCaseResults(id))).then((lists) => {
      if (cancelled) return
      const next: Record<string, EvalRunCaseRow[]> = {}
      selected.forEach((id, i) => {
        next[id] = lists[i]
      })
      setResultsByRun(next)
      setLoadedFor(selectionKey)
    })
    return () => {
      cancelled = true
    }
  }, [selected, selectionKey])

  const selectedReports = useMemo(
    () => selected.map((id) => runs.find((r) => r.runId === id)).filter(Boolean) as EvalRunRow[],
    [selected, runs]
  )
  const comparison = useMemo(() => {
    const baseline = selectedReports[0]
    const labels =
      inputDigests && baseline
        ? Object.fromEntries(
            (resultsByRun[baseline.runId] ?? [])
              .filter((row) => row.caseDigest && inputDigests[row.caseId] === row.caseDigest)
              .map((row) => [row.caseId, inputsByCase[row.caseId]])
          )
        : inputsByCase
    return buildComparison(selectedReports, resultsByRun, labels)
  }, [selectedReports, resultsByRun, inputsByCase, inputDigests])

  const verdictLabel = (verdict: string) =>
    verdict === "pass"
      ? t("compare.pass")
      : verdict === "fail"
        ? t("compare.fail")
        : verdict === "ungraded"
          ? repair("ungraded")
          : repair("missing")
  const toggle = (runId: string) =>
    setOverride((cur) => {
      const base = cur ?? selected
      return base.includes(runId) ? base.filter((id) => id !== runId) : [...base, runId]
    })

  return (
    <div className="flex flex-col gap-3" data-testid="run-comparison-view">
      <div className="flex flex-wrap gap-2">
        {runs.map((r) => (
          <div key={r.runId} className="flex items-center gap-1 text-sm">
            <Checkbox
              checked={selected.includes(r.runId)}
              onCheckedChange={() => toggle(r.runId)}
              aria-label={t("compare.selectRun", { label: r.targetLabel })}
            />
            <span>{r.targetLabel}</span>
            <Badge variant="outline" className="text-[10px]">
              {r.gradedCaseCount ? Math.round(r.passAt1 * 100) + "%" : repair("ungraded")}
            </Badge>
            {selected.includes(r.runId) &&
              (selected[0] === r.runId ? (
                <Badge>{repair("baseline")}</Badge>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setOverride([r.runId, ...selected.filter((id) => id !== r.runId)])}
                >
                  {repair("setBaseline")}
                </Button>
              ))}
          </div>
        ))}
      </div>

      {selected.length < 2 ? (
        <p className="text-muted-foreground text-sm">{t("compare.pickTwo")}</p>
      ) : loading ? (
        <div className="flex flex-col gap-2" role="status" aria-label={t("compare.loading")}>
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : comparison.rows.length === 0 ? (
        <p className="text-muted-foreground text-sm">{t("compare.noCases")}</p>
      ) : (
        <>
          <p className="text-muted-foreground text-sm">
            {repair("matched", {
              count: comparison.rows.filter((row) =>
                row.cells.slice(1).every((cell) => cell.delta !== undefined)
              ).length,
              total: comparison.rows.length,
            })}
          </p>
          {selectedReports.some((run) => !sameComparisonPlan(selectedReports[0], run)) && (
            <p role="note" className="text-sm">
              {repair("differentPlan")}
            </p>
          )}
          {/* <md: per-case cards (the table below is unusable on small screens) */}
          <div className="flex flex-col gap-2 md:hidden" data-testid="compare-cards">
            {comparison.rows.map((row) => (
              <div key={row.caseId} className="rounded-md border p-2">
                <p className="line-clamp-2 text-sm">{row.input || row.caseId}</p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {row.cells.map((cell) => {
                    const run = runs.find((r) => r.runId === cell.runId)
                    return (
                      <Badge
                        key={cell.runId}
                        variant={cell.verdict === "fail" ? "destructive" : "secondary"}
                        className={cn("text-[10px]", cell.regression && "ring-destructive ring-2")}
                      >
                        {run?.targetLabel ?? cell.runId}: {verdictLabel(cell.verdict)}
                      </Badge>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
          <div className="hidden overflow-x-auto md:block">
            <Table className="border-collapse text-sm">
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="border p-2">{t("compare.case")}</TableHead>
                  {comparison.runIds.map((id) => {
                    const run = runs.find((r) => r.runId === id)
                    return (
                      <TableHead key={id} className="border p-2">
                        {run?.targetLabel ?? id}
                      </TableHead>
                    )
                  })}
                </TableRow>
              </TableHeader>
              <TableBody>
                {comparison.rows.map((row) => (
                  <TableRow key={row.caseId}>
                    <TableCell className="border p-2 align-top whitespace-normal">
                      <span className="line-clamp-2">{row.input || row.caseId}</span>
                    </TableCell>
                    {row.cells.map((cell, i) => (
                      <TableCell
                        key={cell.runId}
                        className={cn(
                          "border p-2 text-center",
                          cell.passAt1
                            ? "bg-emerald-500/15"
                            : cell.verdict === "fail"
                              ? "bg-destructive/15"
                              : "",
                          cell.regression && "ring-2 ring-destructive ring-inset"
                        )}
                        data-regression={cell.regression ? "true" : undefined}
                      >
                        <span>{verdictLabel(cell.verdict)}</span>
                        {i > 0 && typeof cell.delta === "number" && cell.delta !== 0 && (
                          <span className="text-muted-foreground ml-1 text-xs">
                            {cell.delta > 0 ? "▲" : "▼"}
                          </span>
                        )}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      )}
    </div>
  )
}
