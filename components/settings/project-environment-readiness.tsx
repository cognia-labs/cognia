"use client"

/**
 * What the next run finds ready: the working copy, the image and the instance
 * (ADR-0281 §8), each on its own. A finished setup says nothing about the image,
 * and neither starts an instance.
 */

import { useFormatter, useNow, useTranslations } from "next-intl"
import { TriangleAlertIcon } from "lucide-react"

import {
  useRunPlaceText,
  whereOf,
  type RunHostName,
} from "@/components/project-environment/run-place-text"
import { ProjectEnvironmentRuntimeDeclaration } from "@/components/settings/project-environment-runtime-declaration"
import { Detail } from "@/components/settings/project-environment-place"
import { SandboxManagementPanels } from "@/components/settings/sandbox-management-panels"
import { FactList, FactRow } from "@/components/surface/fact-list"
import type { StatStripTone } from "@/components/surface/stat-strip"
import { Button } from "@/components/ui/button"
import type { useWorkspaceRuntime } from "@/hooks/sandbox/use-project-runtime-environment"
import type { EnvironmentBuildStatus } from "@/lib/project-environment/environment-client"
import { NOTICE_KEYS, outcomeMessageValues } from "@/lib/sandbox/environment-outcome-message"
import type { EnvironmentForecast, SetupStatus } from "@/lib/sandbox/run-forecast"
import { cn } from "@/lib/utils"
import type { ProjectEnvironmentRun } from "@cognia/plugin-contract/types/project-environment"

export interface ReadinessPart {
  /** A word or two, for the strip on top of the page. */
  short: string
  tone: StatStripTone
  /** What it rests on, one line each. */
  details: string[]
}

export type SetupNotice = NonNullable<ProjectEnvironmentRun["notices"]>[number]

export interface EnvironmentReadiness {
  copy: ReadinessPart
  image: ReadinessPart
  instance: ReadinessPart
}

const COPY_TONE: Record<ProjectEnvironmentRun["status"], StatStripTone> = {
  never: "neutral",
  running: "neutral",
  succeeded: "positive",
  failed: "critical",
  bypassed: "attention",
  cancelled: "attention",
}

export interface ReadinessInput {
  host: RunHostName
  forecast?: EnvironmentForecast
  build?: EnvironmentBuildStatus
  /** The last setup in this folder on this Host. */
  setup?: SetupStatus
  /** What setup left out, also when there was nothing left to run. */
  notices: readonly SetupNotice[]
  /** There is something for a setup to run. */
  hasSetup: boolean
}

/** The three states in words, for the strip and for the chapter. */
export function useEnvironmentReadiness({
  host,
  forecast,
  build,
  setup,
  notices,
  hasSetup,
}: ReadinessInput): EnvironmentReadiness {
  const t = useTranslations("projectEnvironment")
  const tReady = useTranslations("projectEnvironment.readiness")
  const tOutcome = useTranslations("projectEnvironment.outcome")
  const tExit = useTranslations("externalAgent.receipt.exit")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const text = useRunPlaceText(host)
  const ago = (at: number) => format.relativeTime(new Date(at), now)
  const unknown: ReadinessPart = { short: t("card.unknown"), tone: "neutral", details: [] }

  const copy = (): ReadinessPart => {
    if (!setup)
      return hasSetup
        ? { short: tReady("copy.never"), tone: "neutral", details: [t("lastRunNever")] }
        : {
            short: tReady("notNeeded"),
            tone: notices.length > 0 ? "attention" : "neutral",
            details: [tReady("copy.nothing")],
          }
    return {
      short: tReady(`copy.${setup.status}`),
      tone:
        setup.status === "succeeded" && notices.length > 0 ? "attention" : COPY_TONE[setup.status],
      details: [
        t("lastRun", {
          status: t(`initStatus.${setup.status}`),
          time: ago(setup.completedAt ?? setup.startedAt),
        }),
        ...(setup.error ? [setup.error] : []),
      ],
    }
  }

  const image = (): ReadinessPart => {
    if (build?.status === "queued" || build?.status === "building")
      return { short: tReady("image.building"), tone: "neutral", details: [] }
    if (build?.status === "failed")
      return {
        short: tReady("image.failed"),
        tone: "critical",
        details: build.error ? [build.error] : [],
      }
    if (!forecast) return unknown
    const { next } = forecast
    if (next.kind === "refused" || next.kind === "failed")
      return { short: tReady("undecided"), tone: "neutral", details: [tReady("image.undecided")] }
    if (next.kind !== "placed")
      return { short: tReady("notNeeded"), tone: "neutral", details: [tReady("process")] }
    const waiting = next.notices.find((notice) => notice.code === "environment_approval_pending")
    return {
      short: tReady("image.usable"),
      tone: waiting ? "attention" : "positive",
      details: [
        next.image ?? t("runtime.because.built"),
        ...(waiting
          ? [tOutcome(NOTICE_KEYS[waiting.code], outcomeMessageValues(waiting.detail))]
          : []),
      ],
    }
  }

  const instance = (): ReadinessPart => {
    if (!forecast?.instances) return unknown
    const { next, instances } = forecast
    const waiting = instances.waiting
      ? [tReady("instance.waitingCount", { count: instances.waiting })]
      : []
    if (instances.running > 0) {
      // With no sandbox next, everything that runs belongs to other settings.
      const outdated = next.kind === "placed" ? instances.outdated : instances.running
      return {
        short: tReady("instance.running"),
        tone: outdated > 0 ? "attention" : "positive",
        details: [
          tReady("instance.runningCount", { count: instances.running }),
          ...(outdated > 0 ? [tReady("instance.outdated", { count: outdated })] : []),
          ...waiting,
        ],
      }
    }
    if (waiting.length > 0)
      return { short: tReady("instance.waiting"), tone: "attention", details: waiting }
    if (next.kind === "refused" || next.kind === "failed")
      return {
        short: tReady("instance.stops"),
        tone: "critical",
        details: [text.sentence(next)],
      }
    if (whereOf(next).kind === "process")
      return { short: tReady("notNeeded"), tone: "neutral", details: [tReady("process")] }
    const { last } = instances
    return {
      short: tReady("instance.none"),
      tone: "neutral",
      details: [
        last
          ? tReady("instance.last", { exit: tExit(last.reason), time: ago(last.endedAtMs) })
          : tReady("instance.first"),
      ],
    }
  }

  return { copy: copy(), image: image(), instance: instance() }
}

const VALUE_TONE: Record<StatStripTone, string> = {
  positive: "text-emerald-700 dark:text-emerald-400",
  attention: "text-amber-700 dark:text-amber-400",
  critical: "text-destructive",
  neutral: "",
}

export interface ProjectEnvironmentReadinessProps {
  projectId: string
  executionRoot: string
  readiness: EnvironmentReadiness
  notices: readonly SetupNotice[]
  /** The repository's configuration file waits for a person. */
  configPending: boolean
  runtime: ReturnType<typeof useWorkspaceRuntime>
  /** Show the chapter where a pending part is approved. */
  onReview(chapter: "repo-config" | "provisioning"): void
}

export function ProjectEnvironmentReadiness({
  projectId,
  executionRoot,
  readiness,
  notices,
  configPending,
  runtime,
  onReview,
}: ProjectEnvironmentReadinessProps) {
  const t = useTranslations("projectEnvironment")
  const tReady = useTranslations("projectEnvironment.readiness")
  const tPorts = useTranslations("projectEnvironment.runtime.ports")
  const parts = [
    { id: "copy", part: readiness.copy, details: [...readiness.copy.details, executionRoot] },
    { id: "image", part: readiness.image, details: readiness.image.details },
    { id: "instance", part: readiness.instance, details: readiness.instance.details },
  ]
  return (
    <div className="space-y-4" data-testid="project-environment-readiness">
      <FactList pane="environment-pane">
        {parts.map(({ id, part, details }) => (
          <FactRow key={id} label={tReady(`${id}.label`)}>
            <span className={VALUE_TONE[part.tone]} data-testid={`readiness-${id}`}>
              {part.short}
            </span>
            {details.filter(Boolean).map((detail) => (
              <Detail key={detail}>{detail}</Detail>
            ))}
          </FactRow>
        ))}
      </FactList>

      {notices.length > 0 || configPending ? (
        <ul className="space-y-1.5" data-testid="readiness-pending">
          {configPending ? (
            <Pending
              testId="readiness-config-pending"
              review={{ label: tReady("review"), onSelect: () => onReview("repo-config") }}
            >
              {tReady("configPending")}
            </Pending>
          ) : null}
          {notices
            .filter((notice) => t.has(`initNotice.${notice}`))
            .map((notice) => (
              <Pending
                key={notice}
                testId={`project-environment-notice-${notice}`}
                review={
                  notice === "miseNotApproved"
                    ? { label: tReady("review"), onSelect: () => onReview("provisioning") }
                    : undefined
                }
              >
                {t(`initNotice.${notice}`)}
              </Pending>
            ))}
        </ul>
      ) : null}

      {runtime.error ? (
        <p role="alert" className="text-[11px] text-destructive">
          {runtime.error}
        </p>
      ) : null}

      <ProjectEnvironmentRuntimeDeclaration
        files={runtime.files}
        declaration={runtime.declaration}
        approvals={runtime.approvals}
        canApprove={runtime.poolEnabled}
        busy={runtime.busy}
        build={runtime.build}
        onBuild={() => void runtime.buildEnvironment()}
        onCancelBuild={() => void runtime.cancelBuild()}
        onApprove={() => void runtime.approve()}
        onRevoke={(id) => void runtime.revoke(id)}
      />

      {runtime.ports && runtime.ports.length > 0 ? (
        <div className="space-y-2 border-t pt-3" data-testid="runtime-ports">
          <h4 className="text-xs font-medium">{tPorts("title")}</h4>
          {!runtime.portsAvailable ? (
            <p className="text-[11px] text-muted-foreground">{tPorts("desktopRequired")}</p>
          ) : null}
          <ul className="divide-y border-y">
            {runtime.ports.map((port) => (
              <li
                key={port.path}
                className="flex flex-wrap items-center justify-between gap-2 py-1.5"
              >
                <span className="min-w-0 break-all text-xs">
                  {port.label ? `${port.label} · ${port.port}` : port.port}
                </span>
                <div className="flex shrink-0 gap-1">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={runtime.busy || !runtime.portsAvailable}
                    onClick={() => void runtime.openPort(port)}
                  >
                    {tPorts("open")}
                  </Button>
                  {runtime.openedPorts?.[port.path] ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={runtime.busy}
                      onClick={() => void runtime.closePort(port.path)}
                    >
                      {tPorts("close")}
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {runtime.poolEnabled ? <SandboxManagementPanels projectId={projectId} /> : null}
    </div>
  )
}

function Pending({
  testId,
  review,
  children,
}: {
  testId: string
  review?: { label: string; onSelect(): void }
  children: React.ReactNode
}) {
  return (
    <li
      className={cn("flex items-start gap-1.5 text-[11px] leading-snug", VALUE_TONE.attention)}
      data-testid={testId}
    >
      <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">{children}</span>
      {review ? (
        <Button
          size="sm"
          variant="outline"
          className="h-6 px-2 text-[11px]"
          onClick={review.onSelect}
        >
          {review.label}
        </Button>
      ) : null}
    </li>
  )
}
