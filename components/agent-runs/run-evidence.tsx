"use client"

/**
 * What a run did: its steps, the files it changed and the checks it ran. The
 * cockpit's detail pane shows each list in a tab; `RunEvidence` folds the three
 * into a result a person is about to judge (ADR-0288 §1).
 */

import Link from "next/link"
import { useTranslations } from "next-intl"
import {
  ActivityIcon,
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  CircleHelpIcon,
  FileIcon,
  XCircleIcon,
} from "lucide-react"
import {
  isTerminalRunStatus,
  type RunVerificationConclusion,
} from "@cognia/plugin-contract/types/execution/run"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { ExecutionRunDetailState } from "@/hooks/agent-runs/use-execution-run-detail"
import {
  changeKindLabelKey,
  changesAreComplete,
  countedChanges,
  unlistedChangesState,
  type RunChangeEntry,
  type RunChangeSummary,
  type RunDetailProjection,
  type UnlistedChangesState,
  type VerificationArtifact,
} from "@/lib/execution/run-detail-model"
import { formatDuration } from "@/lib/scheduler/format-utils"
import { cn } from "@/lib/utils"

const CONCLUSION_ICON: Record<RunVerificationConclusion, typeof CheckCircle2Icon> = {
  passed: CheckCircle2Icon,
  failed: XCircleIcon,
  inconclusive: CircleHelpIcon,
}

const CONCLUSION_CLASS: Record<RunVerificationConclusion, string> = {
  passed: "text-emerald-600 dark:text-emerald-400",
  failed: "text-red-600 dark:text-red-400",
  // Deliberately amber, not green: output that could not be parsed is a
  // question, and colouring it like a pass is exactly the silent green the
  // verification projection exists to avoid.
  inconclusive: "text-amber-600 dark:text-amber-400",
}

/** What to say when there is no changed path to list. */
export const UNLISTED_CHANGES_LABEL = {
  none: "detail.noChanges",
  uncertain: "detail.changesUncertain",
  pending: "detail.changesPending",
  untracked: "detail.changesUntracked",
} as const satisfies Record<Exclude<UnlistedChangesState, "counted">, string>

export function RunActivityList({
  detail,
}: {
  detail: Pick<RunDetailProjection, "activities" | "omittedActivityCount">
}) {
  const t = useTranslations("agentRuns")
  return (
    <>
      <ul className="space-y-1">
        {detail.activities.map((activity) => (
          <li
            key={activity.id}
            className="flex items-center gap-2 rounded border px-2 py-1 text-xs"
          >
            <Badge variant="outline" className="shrink-0 text-[10px]">
              {t(`activityCategory.${activity.category}`)}
            </Badge>
            <span className="min-w-0 flex-1 truncate">{activity.label}</span>
            <span className="shrink-0 text-muted-foreground">
              {t(`activityStatus.${activity.status}`)}
            </span>
          </li>
        ))}
      </ul>
      {detail.omittedActivityCount > 0 && (
        <p className="pt-2 text-xs text-muted-foreground">
          {t("detail.activityOmitted", { count: detail.omittedActivityCount })}
        </p>
      )}
    </>
  )
}

export function RunChangeList({ changes }: { changes: readonly RunChangeEntry[] }) {
  const t = useTranslations("agentRuns")
  return (
    <ul className="space-y-1">
      {changes.map((change) => (
        <li key={change.path} className="flex items-center gap-2 rounded border px-2 py-1 text-xs">
          <FileIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-mono" title={change.path}>
            {change.path}
          </span>
          {change.sensitive && (
            <Badge variant="outline" className="shrink-0 text-[10px]">
              {t("detail.sensitive")}
            </Badge>
          )}
          {changeKindLabelKey(change.changeKind) && (
            <span className="shrink-0 text-muted-foreground">
              {t(`changeKind.${changeKindLabelKey(change.changeKind)}`)}
            </span>
          )}
        </li>
      ))}
    </ul>
  )
}

/** How often each kind of change was recorded, where the paths stayed on the Host. */
export function RunChangeCounts({ summary }: { summary: RunChangeSummary | undefined }) {
  const t = useTranslations("agentRuns")
  return (
    <>
      <div className="flex flex-wrap gap-1.5">
        {countedChanges(summary).map(({ kind, times }) => (
          <Badge key={kind} variant="outline">
            {t("detail.changeTimes", { kind: t(`changeKind.${kind}`), count: times })}
          </Badge>
        ))}
      </div>
      <p>{t("detail.changesUnnamed")}</p>
    </>
  )
}

export function RunChangesIncomplete() {
  const t = useTranslations("agentRuns")
  return (
    <p className="mb-2 flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-400">
      <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden />
      {t("detail.changesIncomplete")}
    </p>
  )
}

export function RunTestList({ verifications }: { verifications: readonly VerificationArtifact[] }) {
  const t = useTranslations("agentRuns")
  return (
    <ul className="space-y-1">
      {verifications.map(({ id, verification: summary }) => {
        const Icon = CONCLUSION_ICON[summary.conclusion]
        return (
          <li key={id} className="flex items-center gap-2 rounded border px-2 py-1 text-xs">
            <Icon className={cn("size-3.5 shrink-0", CONCLUSION_CLASS[summary.conclusion])} />
            <span className={cn("shrink-0 font-medium", CONCLUSION_CLASS[summary.conclusion])}>
              {t(`tests.${summary.conclusion}`)}
            </span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {summary.conclusion === "inconclusive"
                ? t("tests.inconclusiveHint")
                : t("tests.counts", {
                    passed: summary.passed,
                    failed: summary.failed,
                    skipped: summary.skipped,
                  })}
            </span>
            {summary.durationMs !== undefined && (
              <span className="shrink-0 tabular-nums text-muted-foreground">
                {formatDuration(summary.durationMs)}
              </span>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function Fold({
  label,
  count,
  children,
  ...props
}: {
  label: string
  count: number
  children: React.ReactNode
} & Omit<React.ComponentProps<"details">, "children">) {
  return (
    <details className="group rounded-md border text-xs" {...props}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-md px-2 py-1.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          className="size-3.5 shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none"
          aria-hidden
        />
        <span className="min-w-0 flex-1">{label}</span>
        <span className="tabular-nums text-muted-foreground">{count}</span>
      </summary>
      <div className="px-2 pb-2">{children}</div>
    </details>
  )
}

export interface RunEvidenceProps {
  runId: string
  /** What `useExecutionRunDetail` answered for `runId`. */
  state: ExecutionRunDetailState
  /** Where the run took place, when its owner recorded it. */
  ranOn?: string
}

/** Renders nothing for a run that was never written: there is no evidence to show. */
export function RunEvidence({ runId, state, ranOn }: RunEvidenceProps) {
  const t = useTranslations("agentRuns")
  const { run, detail, journalAvailable, isLoading } = state
  if (isLoading) return <p className="text-xs text-muted-foreground">{t("detail.loading")}</p>
  if (!run) return null
  const unlisted = unlistedChangesState(detail.changeSummary, isTerminalRunStatus(run.status))
  const counted = countedChanges(detail.changeSummary)
  // A check that did not pass is the first thing a person judging the work needs.
  const notPassed = detail.verifications.some((row) => row.verification.conclusion !== "passed")

  return (
    <section
      className="space-y-2 border-t pt-3"
      aria-label={t("evidence.title")}
      data-testid="run-evidence"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">{t("evidence.title")}</h3>
        <Button asChild size="sm" variant="ghost" className="h-7">
          <Link href={runHref(runId)} data-testid="run-evidence-open">
            <ActivityIcon className="size-3.5" aria-hidden />
            {t("evidence.open")}
          </Link>
        </Button>
      </div>
      {ranOn ? (
        <p className="text-xs break-words text-muted-foreground" data-testid="run-evidence-place">
          {t("evidence.ranOn", { place: ranOn })}
        </p>
      ) : null}
      {journalAvailable ? (
        <>
          <Fold
            label={t("tabs.tests")}
            count={detail.verifications.length}
            open={notPassed || undefined}
            data-testid="run-evidence-tests"
          >
            {detail.verifications.length > 0 ? (
              <RunTestList verifications={detail.verifications} />
            ) : (
              <p className="text-muted-foreground">{t("detail.noTests")}</p>
            )}
          </Fold>
          <Fold
            label={t("tabs.changes")}
            count={detail.changes.length || counted.reduce((sum, { times }) => sum + times, 0)}
            data-testid="run-evidence-changes"
          >
            {changesAreComplete(detail.changeSummary) ? null : <RunChangesIncomplete />}
            {detail.changes.length > 0 ? (
              <RunChangeList changes={detail.changes} />
            ) : unlisted === "counted" ? (
              <div className="space-y-2">
                <RunChangeCounts summary={detail.changeSummary} />
              </div>
            ) : (
              <p className="text-muted-foreground">{t(UNLISTED_CHANGES_LABEL[unlisted])}</p>
            )}
          </Fold>
          <Fold
            label={t("tabs.activity")}
            count={detail.activities.length + detail.omittedActivityCount}
            data-testid="run-evidence-activity"
          >
            {detail.activities.length > 0 ? (
              <RunActivityList detail={detail} />
            ) : (
              <p className="text-muted-foreground">{t("detail.noActivity")}</p>
            )}
          </Fold>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">{t("detail.journalUnavailable")}</p>
      )}
    </section>
  )
}

/** The cockpit's page for one run. */
export function runHref(runId: string): string {
  return `/agent-runs?run=${encodeURIComponent(runId)}`
}
