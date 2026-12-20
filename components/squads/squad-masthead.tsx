"use client"

/**
 * Pinned masthead for a single Squad: identity, current state, and primary
 * actions mounted above the active tab so controls stay visible without
 * claiming a dedicated side column beside run detail.
 *
 * When Start is disabled, the blocking reason is rendered visibly in the
 * layout (not only in a `title` tooltip) so touch devices also explain why
 * the button is inactive.
 *
 * "Configure" opens `SquadEditSheet` in place over this page rather than
 * navigating away to Settings. An "Open run" link is intentionally omitted
 * here because Overview's Latest run card and the Runs tab already provide it.
 *
 * Keeps the `squad-fleet-inspector` test id intentionally because the E2E
 * suites (`tests/e2e/agent-runs/squad-run-controls.spec.ts`,
 * `tests/e2e/mobile/squad-remote-start.spec.ts`) target this control surface
 * by that id.
 */

import { useTranslations } from "next-intl"
import { ArrowLeftIcon, InfoIcon, SettingsIcon } from "lucide-react"

import { TeamRunControls } from "@/components/squads/team-run-controls"
import { AgentTeamAvatar } from "@/components/squads/agent-team-avatar"
import { StatusBadge } from "@/components/status-badge"
import { RunEstimateHint } from "@/components/usage/run-estimate-hint"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import type { SquadRunControl } from "@/hooks/squads/use-squad-run-control"
import { combineHarness, harnessFromTeammateRuntime } from "@/lib/usage/run-estimate/harness"
import { cn } from "@/lib/utils"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"

/** Statuses whose controls are Pause / Resume / Stop rather than Start. */
const START_HIDDEN_STATUSES: ReadonlySet<string> = new Set(["executing", "planning", "paused"])

export interface SquadMastheadProps {
  squad: AgentTeam
  memberCount: number
  /** Open reviews on this Squad's runs. */
  waitingCount: number
  control: SquadRunControl
  /** Present where the Squad view replaces the list (a phone): a way back to it. */
  onBack?: () => void
  /** Opens this Squad's edit drawer. */
  onConfigure: () => void
  /**
   * Each member's configured `runtime`, for the run estimate's harness
   * (ADR-0232). Omitted: the harness is unknown and the estimate ignores it.
   */
  teammateRuntimes?: readonly (string | undefined)[]
  className?: string
}

export function SquadMasthead({
  squad,
  memberCount,
  waitingCount,
  control,
  onBack,
  onConfigure,
  teammateRuntimes,
  className,
}: SquadMastheadProps) {
  const t = useTranslations("squads.fleet")
  const tControl = useTranslations("squads.fleet.control")
  const tRun = useTranslations("agentRuns.outcome")
  const refused = Boolean(control.startOutcome && !control.startOutcome.started)
  // Only while Start is the verb on offer: a live or paused run has its own
  // controls, and "Sending…" while busy is transient, not a reason.
  const startOffered = !START_HIDDEN_STATUSES.has(control.status)
  const showStartReason = startOffered && !control.busy && Boolean(control.startDisabledReason)

  return (
    <header
      className={cn("@container/squad-masthead shrink-0 px-4 pt-3", className)}
      data-testid="squad-fleet-inspector"
    >
      <div className="flex flex-col gap-3 @2xl/squad-masthead:flex-row @2xl/squad-masthead:items-start @2xl/squad-masthead:justify-between">
        <div className="flex min-w-0 items-start gap-2">
          {onBack ? (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="-ml-2 size-8 shrink-0"
              onClick={onBack}
              aria-label={t("detail.back")}
              data-testid="squad-detail-back"
            >
              <ArrowLeftIcon aria-hidden className="size-4" />
            </Button>
          ) : null}
          <AgentTeamAvatar subject={squad} className="size-10" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="min-w-0 truncate text-base font-semibold" data-testid="squad-name">
                {squad.name}
              </h2>
              <StatusBadge
                value={control.status}
                labelNamespace="agentTeam.status"
                className="text-[10px]"
                pulse={control.status === "executing" || control.status === "planning"}
              />
              {waitingCount > 0 ? (
                <Badge
                  variant="destructive"
                  className="text-[10px]"
                  data-testid="squad-masthead-waiting"
                >
                  {t("detail.waitingCount", { count: waitingCount })}
                </Badge>
              ) : null}
            </div>
            <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
              {t("memberCount", { count: memberCount })}
              {squad.description ? ` · ${squad.description}` : ""}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <TeamRunControls
            status={control.status}
            ultracodeEnabled={squad.config?.ultracode?.enabled}
            onStart={() => void control.start({ retry: control.retryable })}
            onStartUltracode={() => void control.start({ ultracode: true })}
            onPause={control.canPause ? () => void control.control("pause") : undefined}
            onResume={control.canResume ? () => void control.control("resume") : undefined}
            onStop={control.canStop ? () => void control.control("stop") : undefined}
            {...(control.startDisabledReason
              ? { startDisabledReason: control.startDisabledReason }
              : {})}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1.5"
            onClick={onConfigure}
            data-testid="squad-fleet-configure"
          >
            <SettingsIcon aria-hidden className="size-3.5" />
            {t("configure")}
          </Button>
        </div>
      </div>

      {showStartReason ? (
        <p
          className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground"
          data-testid="squad-start-reason"
        >
          <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
          <span className="line-clamp-2">
            {t("detail.cannotStart", { reason: control.startDisabledReason ?? "" })}
          </span>
        </p>
      ) : null}

      {startOffered ? (
        <RunEstimateHint
          className="mt-2"
          query={{
            surface: "team",
            harness:
              teammateRuntimes && teammateRuntimes.length > 0
                ? combineHarness(teammateRuntimes.map(harnessFromTeammateRuntime))
                : null,
            model: squad.config?.defaultModel ?? null,
            providerId: squad.config?.defaultProvider ?? null,
          }}
          data-testid="squad-start-estimate"
        />
      ) : null}

      {refused ? (
        <div
          role="alert"
          className="mt-3 space-y-2 border-l-2 border-destructive pl-3 text-sm"
          data-testid="squad-start-refusal"
        >
          <p>{control.refusalMessage}</p>
          {control.startOutcome?.consentCode ? (
            <p>
              {tRun("consentCode")} <code>{control.startOutcome.consentCode}</code>
            </p>
          ) : null}
          {control.refusalBlockers.length > 0 ? (
            <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
              {control.refusalBlockers.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          ) : null}
          {control.retryable ? (
            <Button
              size="sm"
              variant="outline"
              disabled={control.busy}
              onClick={() => void control.start({ retry: true })}
            >
              {tControl("retryStart")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </header>
  )
}

export default SquadMasthead
