"use client"

/**
 * What is actually installed behind the configured Agents, and whether Cognia
 * has certified it.
 *
 * It lists only the runtimes the saved Agents actually bind to, rather than
 * every catalogued runtime. Two reasons: a probe spawns a process with a
 * multi-second timeout, so sweeping all fifteen would spend a minute of the
 * user's machine on runtimes they do not use; and a runtime nobody references
 * has nothing to say beyond "not installed", which is not news.
 *
 * @see lib/ai/agent/external/lifecycle/service.ts
 * @see packages/agent-runtime-kit/src/lifecycle/runtime-version.ts for the policy
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertTriangle,
  BadgeCheck,
  CircleDashed,
  CircleHelp,
  ExternalLink,
  PackageX,
  RefreshCw,
  ShieldQuestion,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { SettingsStack } from "@/components/settings/common/settings-block"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { EngineInstall, inspectEngine } from "./engine-install"
import { runsExternalAgentProcessesLocally } from "@/lib/ai/agent/external/agent-transport"
import { lifecycleErrorMessage } from "@/lib/ai/agent/external/lifecycle/error-messages"
import { findRuntimeById, isUnpinnedLaunch } from "@/lib/ai/agent/external/config/install-catalog"
import {
  versionVerdictKey,
  type VersionVerdictKey,
} from "@/lib/ai/agent/external/config/runtime-version"
import { resumeSemanticsForPreset } from "@/lib/agent-ecosystem/runtime-link"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"
import type { ExternalAgentRuntimeStatus } from "@cognia/plugin-contract/types/agent/external-agent-lifecycle"
import { cn } from "@/lib/utils"

/** One runtime's row: either the status, or why it could not be read. */
interface RuntimeGovernanceRow {
  /** The {@link RuntimeTarget.question} this answers. */
  question: string
  status?: ExternalAgentRuntimeStatus
  error?: unknown
}

/** A runtime the saved Agents bind to. */
interface RuntimeTarget {
  runtimeId: string
  /** Changes with the programs those Agents start, and with every re-check. */
  question: string
  agentCount: number
}

export interface RuntimeGovernancePanelProps {
  title?: string
  /**
   * Loads one runtime's status. Defaults to the lifecycle service; injectable
   * so a test can drive every verdict without a host that has processes.
   */
  inspectRuntime?: (runtimeId: string) => Promise<ExternalAgentRuntimeStatus>
  /** Whether this host can see installed runtimes at all. */
  hostSupported?: boolean
}

const VERDICT_ICON: Record<
  VersionVerdictKey,
  { icon: typeof BadgeCheck; className: string; variant: "default" | "secondary" | "destructive" }
> = {
  certified: { icon: BadgeCheck, className: "text-emerald-600", variant: "default" },
  supportedUncertified: {
    icon: ShieldQuestion,
    className: "text-amber-600",
    variant: "secondary",
  },
  unsupported: { icon: AlertTriangle, className: "text-destructive", variant: "destructive" },
  damaged: { icon: AlertTriangle, className: "text-destructive", variant: "destructive" },
  unparseable: { icon: CircleHelp, className: "text-muted-foreground", variant: "secondary" },
  missing: { icon: PackageX, className: "text-muted-foreground", variant: "secondary" },
  notChecked: { icon: CircleDashed, className: "text-muted-foreground", variant: "secondary" },
}

/** The bound runtimes and the programs their Agents start. */
function describeTargets(agents: ReturnType<typeof useExternalAgentStore.getState>["agents"]) {
  const targets = new Map<string, { launches: Set<string>; agentCount: number }>()
  for (const agent of Object.values(agents)) {
    const runtimeId = agent.runtimeBinding?.runtimeId
    if (!runtimeId) continue
    const target = targets.get(runtimeId) ?? { launches: new Set<string>(), agentCount: 0 }
    target.launches.add(agent.process?.command ?? "")
    target.agentCount += 1
    targets.set(runtimeId, target)
  }
  return [...targets]
    .map(([runtimeId, { launches, agentCount }]) => ({
      runtimeId,
      launches: [...launches].sort(),
      agentCount,
    }))
    .sort((left, right) => left.runtimeId.localeCompare(right.runtimeId))
}

export function RuntimeGovernancePanel({
  title,
  inspectRuntime = inspectEngine,
  hostSupported = runsExternalAgentProcessesLocally(),
}: RuntimeGovernancePanelProps = {}) {
  const t = useTranslations("externalAgent.runtimes")
  const tErrors = useTranslations("externalAgent.lifecycleErrors")
  const [request, setRequest] = useState(0)
  /** How often each runtime was asked about again on its own, after an install. */
  const [rechecks, setRechecks] = useState<Record<string, number>>({})

  // Only what the saved Agents actually run. `runtimeBinding` is written when a
  // config is created and backfilled at startup, so an Agent configured before
  // the catalog existed still appears here. Selected as text, so that renaming
  // an Agent, or writing an answer back onto its config, is no change at all.
  const described = useExternalAgentStore((state) => JSON.stringify(describeTargets(state.agents)))
  const targets = useMemo(
    () =>
      (JSON.parse(described) as ReturnType<typeof describeTargets>).map(
        ({ runtimeId, launches, agentCount }): RuntimeTarget => ({
          runtimeId,
          question: JSON.stringify([request, rechecks[runtimeId] ?? 0, launches]),
          agentCount,
        })
      ),
    [described, rechecks, request]
  )

  // Each answer carries the question it answers, so "is a check in flight" is
  // derived rather than a second piece of state an effect has to set. That also
  // keeps the previous verdicts on screen while a re-check runs, instead of
  // blanking the panel between the click and the answer.
  const [rows, setRows] = useState<Record<string, RuntimeGovernanceRow>>({})
  const asked = useRef(new Map<string, string>())

  const inspectable = hostSupported && targets.length > 0
  const loading =
    inspectable && targets.some((target) => rows[target.runtimeId]?.question !== target.question)

  // A probe starts a process, so each question is asked once: a change to one
  // Agent must not check every other engine again.
  useEffect(() => {
    if (!inspectable) return
    for (const { runtimeId, question } of targets) {
      if (asked.current.get(runtimeId) === question) continue
      asked.current.set(runtimeId, question)
      const settle = (row: Omit<RuntimeGovernanceRow, "question">) => {
        if (asked.current.get(runtimeId) !== question) return
        setRows((previous) => ({ ...previous, [runtimeId]: { question, ...row } }))
      }
      // One runtime failing must not blank the whole panel: the other verdicts
      // are still true.
      void inspectRuntime(runtimeId).then(
        (status) => settle({ status }),
        (error: unknown) => settle({ error })
      )
    }
  }, [inspectable, inspectRuntime, targets])

  return (
    <SettingsStack>
      <section data-testid="runtime-governance-panel">
        <div className="flex flex-col gap-3 @md/settings-stack:flex-row [[data-detail-density=stacked]_&]:flex-col @md/settings-stack:items-start @md/settings-stack:justify-between">
          <div className="min-w-0">
            <h3 tabIndex={-1} data-detail-heading="runtimes" className="text-base font-semibold">
              {title ?? t("title")}
            </h3>
            <p className="mt-1 text-xs text-muted-foreground">{t("description")}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full @md/settings-stack:w-auto [[data-detail-density=stacked]_&]:w-full"
            onClick={() => setRequest((previous) => previous + 1)}
            disabled={loading || !inspectable}
            data-testid="runtime-governance-refresh"
          >
            <RefreshCw
              className={cn("mr-2 size-4", loading && "animate-spin")}
              aria-hidden="true"
            />
            {t("refresh")}
          </Button>
        </div>

        <div className="mt-4">
          {!hostSupported ? (
            <p
              className="text-xs text-muted-foreground"
              data-testid="runtime-governance-unsupported"
            >
              {t("hostCannotInspect")}
            </p>
          ) : targets.length === 0 ? (
            <Empty className="border-0 py-6">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <PackageX className="size-6" />
                </EmptyMedia>
                <EmptyTitle>{t("emptyTitle")}</EmptyTitle>
                <EmptyDescription>{t("emptyDescription")}</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ul className="divide-y divide-border/60">
              {targets.map((target) => {
                const row = rows[target.runtimeId]
                return row ? (
                  <RuntimeRow
                    key={target.runtimeId}
                    target={target}
                    row={row}
                    recheck={() =>
                      setRechecks((previous) => ({
                        ...previous,
                        [target.runtimeId]: (previous[target.runtimeId] ?? 0) + 1,
                      }))
                    }
                    t={t}
                    tErrors={tErrors}
                  />
                ) : (
                  <li key={target.runtimeId} className="py-4 first:pt-0 last:pb-0">
                    <Skeleton className="h-20 w-full" />
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </section>
    </SettingsStack>
  )
}

type Translator = ReturnType<typeof useTranslations>

function RuntimeRow({
  target: { runtimeId, agentCount },
  row,
  recheck,
  t,
  tErrors,
}: {
  target: RuntimeTarget
  row: RuntimeGovernanceRow
  recheck: () => void
  t: Translator
  tErrors: Translator
}) {
  const entry = findRuntimeById(runtimeId)
  const name = entry?.displayName ?? runtimeId

  if (!row.status) {
    return (
      <li className="py-4 first:pt-0 last:pb-0" data-testid={`runtime-row-${runtimeId}`}>
        <p className="text-sm font-medium">{name}</p>
        <p className="mt-1 text-xs text-destructive">
          {lifecycleErrorMessage(row.error, (key) => tErrors(key))}
        </p>
      </li>
    )
  }

  const { assessment, ownership, otherProgram, activeSessionCount } = row.status
  const verdictKey = versionVerdictKey(assessment)
  const verdict = VERDICT_ICON[verdictKey]
  const VerdictIcon = verdict.icon

  return (
    <li className="space-y-2 py-4 first:pt-0 last:pb-0" data-testid={`runtime-row-${runtimeId}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 truncate text-sm font-medium">{name}</span>
        <Badge variant="outline" className="text-[10px]">
          {t(`ownership.${ownership}`)}
        </Badge>
        <Badge
          variant={verdict.variant}
          className="gap-1 text-[10px]"
          data-testid={`runtime-verdict-${runtimeId}`}
        >
          <VerdictIcon className={cn("size-3", verdict.className)} aria-hidden="true" />
          {t(`verdict.${verdictKey}`)}
        </Badge>
      </div>

      <p className="text-xs text-muted-foreground">{t(`verdictHelp.${verdictKey}`)}</p>
      <EngineInstall runtimeId={runtimeId} missing={verdictKey === "missing"} recheck={recheck} />

      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs @md/settings-stack:grid-cols-2">
        <Field
          label={t("detectedVersion")}
          value={
            assessment.detectedVersion ??
            (verdictKey === "notChecked" ? t("verdict.notChecked") : t("versionUnknown"))
          }
        />
        {ownership === "system" ? (
          <Field
            label={t("supportedRange")}
            value={assessment.supportedRange ?? t("noSupportedRange")}
          />
        ) : null}
        {assessment.executablePath ? (
          <Field label={t("executable")} value={assessment.executablePath} mono />
        ) : null}
        <Field label={t("usedBy")} value={String(agentCount)} />
        <Field label={t("activeSessions")} value={String(activeSessionCount)} />
        {/* A managed engine's card answers this for each of its profiles. */}
        {entry && ownership !== "managed" ? (
          <Field
            label={t("resumeLabel")}
            value={t(`resume.${resumeSemanticsForPreset(entry.presetIds[0]) ?? "negotiated"}`)}
          />
        ) : null}
      </dl>

      {otherProgram.length > 0 ? (
        <p
          className="rounded-sm bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
          data-testid={`runtime-other-program-${runtimeId}`}
        >
          {t("otherProgram", { count: otherProgram.length })}
        </p>
      ) : null}

      {/* An `npx -y <pkg>` launch re-downloads the package on every start, so
          the version above describes the last run, not necessarily the next. */}
      {entry && isUnpinnedLaunch(entry) ? (
        <p
          className="rounded-sm bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
          data-testid={`runtime-unpinned-${runtimeId}`}
        >
          {t("unpinnedLaunch")}
        </p>
      ) : null}

      {entry ? (
        <p className="text-xs text-muted-foreground" data-testid={`runtime-guidance-${runtimeId}`}>
          {t(`guidance.${ownership}`)}
        </p>
      ) : null}

      {entry?.docsUrl ? (
        <a
          className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-2 hover:underline"
          href={entry.docsUrl}
          target="_blank"
          rel="noreferrer"
        >
          <ExternalLink className="size-3" aria-hidden="true" />
          {t("openDocs")}
        </a>
      ) : null}
    </li>
  )
}

function Field({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex min-w-0 gap-1">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className={cn("min-w-0 truncate", mono && "font-mono")}>{value}</dd>
    </div>
  )
}
