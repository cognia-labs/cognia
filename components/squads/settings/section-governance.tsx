"use client"

/**
 * Workspace settings → Governance section.
 *
 * Surfaces the full `TeamGovernancePolicy`: plan-approval flags, token
 * budget thresholds, escalation policy, refusal detection. Patches the
 * team config in place via `updateTeamConfig`.
 *
 * The governance fields are intentionally exposed as a single dense Card.
 * Operators tune them rarely — when they do, they want everything in front
 * of them rather than buried in collapsibles.
 */

import { useCallback, useMemo, useState } from "react"
import { useTranslations } from "next-intl"

import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { DEFAULT_TEAM_CONFIG } from "@cognia/plugin-contract/types/agent/agent-team"
import type {
  AgentTeam,
  AgentTeamConfig,
  TeamBudgetEscalationAction,
  TeamGovernancePolicy,
} from "@cognia/plugin-contract/types/agent/agent-team"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import {
  clampMaxRevisions,
  DEFAULT_TASK_REVIEW_MAX_REVISIONS,
  isTaskReviewEnabled,
  MAX_TASK_REVIEW_REVISIONS,
} from "@/lib/squads/gates/task-review-policy"
import { isAutonomousSquad } from "@/lib/squads/autonomy/mode"
import { resolveEffectiveSquadBudget } from "@/lib/squads/gates/budget-guard"
import { markSettingsSaved } from "./settings-save-indicator"
import { ConfirmActionDialog } from "@/components/shared/confirm-action-dialog"

/** Escalation actions that change runtime blocking — require confirmation. */
const DANGEROUS_CRITICAL: ReadonlySet<TeamBudgetEscalationAction> = new Set([
  "pause_for_review",
  "handoff_to_background",
])

export interface GovernanceSectionProps {
  team: AgentTeam
}

/** Runtime defaults for the nudge guards, so the panel cannot drift from them. */
const DEFAULT_NUDGES: Required<NonNullable<AgentTeamConfig["nudges"]>> = {
  enabled: DEFAULT_TEAM_CONFIG.nudges?.enabled ?? true,
  maxPerMemberPerHour: DEFAULT_TEAM_CONFIG.nudges?.maxPerMemberPerHour ?? 2,
  busySignalWindowMs: DEFAULT_TEAM_CONFIG.nudges?.busySignalWindowMs ?? 60_000,
}

const ESCALATION_ACTIONS: ReadonlyArray<TeamBudgetEscalationAction> = [
  "notify",
  "pause_for_review",
  "reduce_concurrency",
  "handoff_to_background",
]

function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min
  return Math.max(min, Math.min(max, value))
}

export function GovernanceSection({ team }: GovernanceSectionProps) {
  const t = useTranslations("agentTeamsWorkspace.settings.governance")
  const tEsc = useTranslations("agentTeamsWorkspace.settings.governance.escalationOption")
  const tConfirm = useTranslations("agentTeamsWorkspace.settings.confirm")
  const updateTeamConfig = useAgentTeamStore((s) => s.updateTeamConfig)
  const [pendingCritical, setPendingCritical] = useState<TeamBudgetEscalationAction | null>(null)

  // On whatever the switch says: the policy requires it for parallel writers.
  const taskReviewRequired =
    isTaskReviewEnabled(team.config) && team.config.taskReview?.enabled !== true

  const effectiveBudget = useMemo(() => resolveEffectiveSquadBudget(team.config), [team.config])
  // Members change an autonomous plan themselves, and its limit is a hard one
  // (ADR-0278). What was set for coordinated runs is kept, shown as not in use.
  const autonomous = isAutonomousSquad(team.config)
  const savedBudget = useMemo(
    () => resolveEffectiveSquadBudget({ ...team.config, executionMode: "coordinated" }),
    [team.config]
  )
  const policy: TeamGovernancePolicy = useMemo(() => {
    const raw = team.config.governancePolicy
    return {
      approval: {
        requirePlanApproval:
          raw?.approval.requirePlanApproval ?? Boolean(team.config.requirePlanApproval),
        requireDelegationApproval: raw?.approval.requireDelegationApproval ?? false,
        ...(raw?.approval.requireResultReview !== undefined
          ? { requireResultReview: raw.approval.requireResultReview }
          : {}),
      },
      budget: {
        tokenBudget: effectiveBudget.limit,
        warningThreshold: effectiveBudget.warnAt,
        criticalThreshold: savedBudget.critAt,
        onCritical: savedBudget.onCritical,
      },
      escalation: raw?.escalation ?? {
        allowOperatorPatternOverride: true,
        pauseOnHighRisk: false,
      },
      ...(raw?.delivery ? { delivery: raw.delivery } : {}),
    }
  }, [effectiveBudget, savedBudget, team.config.governancePolicy, team.config.requirePlanApproval])

  const patchConfig = useCallback(
    (patch: Partial<AgentTeamConfig>) => {
      updateTeamConfig(team.id, { ...team.config, ...patch })
      markSettingsSaved()
    },
    [team.config, team.id, updateTeamConfig]
  )

  const patchPolicy = useCallback(
    (next: TeamGovernancePolicy) => {
      patchConfig({ governancePolicy: next })
    },
    [patchConfig]
  )

  const applyOnCritical = useCallback(
    (action: TeamBudgetEscalationAction) => {
      patchPolicy({ ...policy, budget: { ...policy.budget, onCritical: action } })
    },
    [patchPolicy, policy]
  )

  // Defaults come from the type's own DEFAULT_TEAM_CONFIG so the numbers the
  // operator sees are the numbers the runtime uses when the field is unset —
  // hard-coding them here is how a settings panel drifts from its runtime.
  const nudges = team.config.nudges ?? DEFAULT_NUDGES

  const patchNudges = useCallback(
    (patch: Partial<NonNullable<AgentTeamConfig["nudges"]>>) => {
      patchConfig({
        nudges: { ...DEFAULT_NUDGES, ...(team.config.nudges ?? {}), ...patch },
      })
    },
    [patchConfig, team.config.nudges]
  )

  const handleOnCriticalChange = (v: string) => {
    const action = v as TeamBudgetEscalationAction
    if (DANGEROUS_CRITICAL.has(action)) {
      setPendingCritical(action)
      return
    }
    applyOnCritical(action)
  }

  return (
    <Card className="space-y-4 p-4">
      <p className="text-sm font-medium">{t("title")}</p>
      <p className="text-xs text-muted-foreground">{t("description")}</p>

      {/* Approval */}
      <div className="space-y-2">
        <p className="text-xs font-medium">{t("approval.heading")}</p>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("approval.requirePlanApproval")}</Label>
          <Switch
            checked={policy.approval.requirePlanApproval}
            onCheckedChange={(v) =>
              patchPolicy({
                ...policy,
                approval: { ...policy.approval, requirePlanApproval: v },
              })
            }
          />
        </div>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("approval.requireDelegationApproval")}</Label>
          <Switch
            checked={policy.approval.requireDelegationApproval}
            onCheckedChange={(v) =>
              patchPolicy({
                ...policy,
                approval: { ...policy.approval, requireDelegationApproval: v },
              })
            }
          />
        </div>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("approval.requireResultReview")}</Label>
          <Switch
            checked={policy.approval.requireResultReview === true}
            onCheckedChange={(v) =>
              patchPolicy({
                ...policy,
                approval: { ...policy.approval, requireResultReview: v },
              })
            }
          />
        </div>
        <p className="text-[11px] text-muted-foreground">{t("approval.requireResultReviewHint")}</p>

        {/* Blocking lead review (ADR-0071). Sits under Approval because it is
            the automated sibling of requireResultReview — the two compose. */}
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("approval.taskReview")}</Label>
          <Switch
            data-testid="task-review-toggle"
            checked={isTaskReviewEnabled(team.config)}
            disabled={taskReviewRequired}
            onCheckedChange={(v) =>
              patchConfig({ taskReview: { ...team.config.taskReview, enabled: v } })
            }
          />
        </div>
        <p className="text-[11px] text-muted-foreground">{t("approval.taskReviewHint")}</p>
        {taskReviewRequired && (
          <p className="text-[11px] text-muted-foreground" data-testid="task-review-required">
            {t("approval.taskReviewRequiredHint")}
          </p>
        )}
        {isTaskReviewEnabled(team.config) && (
          <div className="flex items-center justify-between gap-2">
            <Label className="text-xs">{t("approval.taskReviewMaxRevisions")}</Label>
            <Input
              type="number"
              min={0}
              max={MAX_TASK_REVIEW_REVISIONS}
              className="h-7 w-20 text-xs"
              data-testid="task-review-max-revisions"
              defaultValue={
                team.config.taskReview?.maxRevisions ?? DEFAULT_TASK_REVIEW_MAX_REVISIONS
              }
              onBlur={(e) =>
                patchConfig({
                  taskReview: {
                    ...team.config.taskReview,
                    // Same bounds the runtime resolves against — see task-review-policy.
                    maxRevisions: clampMaxRevisions(Number.parseInt(e.target.value, 10)),
                  },
                })
              }
            />
          </div>
        )}
      </div>

      {/* Budget */}
      <div className="space-y-2">
        <p className="text-xs font-medium">{t("budget.heading")}</p>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div className="space-y-1">
            <Label className="text-xs">{t("budget.tokenBudget")}</Label>
            <Input
              type="number"
              min={0}
              value={policy.budget.tokenBudget}
              onChange={(e) =>
                patchPolicy({
                  ...policy,
                  budget: {
                    ...policy.budget,
                    tokenBudget: Math.max(0, parseInt(e.target.value, 10) || 0),
                  },
                })
              }
              className="h-8 text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">{t("budget.warningThreshold")}</Label>
            <Input
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={policy.budget.warningThreshold}
              onChange={(e) => {
                const nextWarn = clamp(parseFloat(e.target.value), 0, 1)
                patchPolicy({
                  ...policy,
                  budget: {
                    ...policy.budget,
                    warningThreshold: nextWarn,
                    criticalThreshold: Math.max(nextWarn, policy.budget.criticalThreshold),
                  },
                })
              }}
              className="h-8 text-xs"
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">{t("budget.criticalThreshold")}</Label>
            <Input
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={effectiveBudget.critAt}
              disabled={autonomous}
              onChange={(e) =>
                patchPolicy({
                  ...policy,
                  budget: {
                    ...policy.budget,
                    criticalThreshold: clamp(
                      parseFloat(e.target.value),
                      policy.budget.warningThreshold,
                      1
                    ),
                  },
                })
              }
              className="h-8 text-xs"
            />
          </div>
        </div>
        {effectiveBudget.conflict ? (
          <p
            className="text-[11px] text-amber-600 dark:text-amber-400"
            data-testid="budget-conflict-note"
          >
            {t("budget.legacyConflictHint", {
              active: effectiveBudget.conflict.legacyTokenBudget,
              governance: effectiveBudget.conflict.governanceTokenBudget,
            })}
          </p>
        ) : null}
        <div className="space-y-1">
          <Label className="text-xs">{t("budget.onCritical")}</Label>
          <Select
            value={effectiveBudget.onCritical}
            onValueChange={handleOnCriticalChange}
            disabled={autonomous}
          >
            <SelectTrigger className="h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ESCALATION_ACTIONS.map((action) => (
                <SelectItem key={action} value={action}>
                  {tEsc(action)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {autonomous && (
            <p className="text-[11px] text-muted-foreground">{t("budget.autonomous")}</p>
          )}
        </div>
      </div>

      {/* Escalation */}
      <div className="space-y-2">
        <p className="text-xs font-medium">{t("escalation.heading")}</p>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("escalation.allowOperatorPatternOverride")}</Label>
          <Switch
            checked={policy.escalation.allowOperatorPatternOverride}
            onCheckedChange={(v) =>
              patchPolicy({
                ...policy,
                escalation: { ...policy.escalation, allowOperatorPatternOverride: v },
              })
            }
          />
        </div>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("escalation.pauseOnHighRisk")}</Label>
          <Switch
            checked={policy.escalation.pauseOnHighRisk}
            onCheckedChange={(v) =>
              patchPolicy({
                ...policy,
                escalation: { ...policy.escalation, pauseOnHighRisk: v },
              })
            }
          />
        </div>
      </div>

      {/* Adaptive re-planning (config-level) */}
      <div className="space-y-2">
        <p className="text-xs font-medium">{t("adaptiveReplan.heading")}</p>
        <p className="text-[11px] text-muted-foreground">
          {t(autonomous ? "adaptiveReplan.autonomous" : "adaptiveReplan.description")}
        </p>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("adaptiveReplan.enabled")}</Label>
          <Switch
            checked={team.config.adaptiveReplan?.enabled === true}
            disabled={autonomous}
            onCheckedChange={(v) =>
              patchConfig({ adaptiveReplan: { ...team.config.adaptiveReplan, enabled: v } })
            }
          />
        </div>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("adaptiveReplan.requireApproval")}</Label>
          <Switch
            checked={team.config.adaptiveReplan?.requireApproval === true}
            disabled={autonomous}
            onCheckedChange={(v) =>
              patchConfig({ adaptiveReplan: { ...team.config.adaptiveReplan, requireApproval: v } })
            }
          />
        </div>
      </div>

      {/* Autonomous progress ledger (stall detection + escalation) */}
      <div className="space-y-2">
        <p className="text-xs font-medium">{t("progressLedger.heading")}</p>
        <p className="text-[11px] text-muted-foreground">
          {t(autonomous ? "progressLedger.autonomous" : "progressLedger.description")}
        </p>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("progressLedger.enabled")}</Label>
          <Switch
            checked={team.config.progressLedger?.enabled === true}
            disabled={autonomous}
            onCheckedChange={(v) =>
              patchConfig({ progressLedger: { ...team.config.progressLedger, enabled: v } })
            }
          />
        </div>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("progressLedger.allowAutonomousConsensus")}</Label>
          <Switch
            checked={team.config.progressLedger?.allowAutonomousConsensus === true}
            disabled={autonomous || team.config.progressLedger?.enabled !== true}
            onCheckedChange={(v) =>
              patchConfig({
                progressLedger: { ...team.config.progressLedger, allowAutonomousConsensus: v },
              })
            }
          />
        </div>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("progressLedger.allowAutonomousDelegation")}</Label>
          <Switch
            checked={team.config.progressLedger?.allowAutonomousDelegation === true}
            disabled={autonomous || team.config.progressLedger?.enabled !== true}
            onCheckedChange={(v) =>
              patchConfig({
                progressLedger: { ...team.config.progressLedger, allowAutonomousDelegation: v },
              })
            }
          />
        </div>
      </div>

      {/* Refusal detection (config-level, not policy-level) */}
      <div className="space-y-2">
        <p className="text-xs font-medium">{t("refusal.heading")}</p>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("refusal.detect")}</Label>
          <Switch
            checked={team.config.detectRefusal === true}
            onCheckedChange={(v) => patchConfig({ detectRefusal: v })}
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">{t("refusal.patterns")}</Label>
          <Textarea
            rows={3}
            value={(team.config.refusalPatterns ?? []).join("\n")}
            onChange={(e) =>
              patchConfig({
                refusalPatterns: e.target.value
                  .split("\n")
                  .map((p) => p.trim())
                  .filter(Boolean),
              })
            }
            placeholder={t("refusal.patternsPlaceholder")}
            className="text-xs"
          />
        </div>
      </div>

      {/* Guarded nudges. The runtime has honoured `config.nudges` since it was
          added — parsing a provider rate-limit cooldown and scheduling one
          "continue" nudge instead of aborting the wave — but no surface ever
          exposed it, so every team silently ran on the defaults below. */}
      <div className="space-y-2" data-testid="governance-nudges">
        <p className="text-xs font-medium">{t("nudges.heading")}</p>
        <p className="text-[11px] text-muted-foreground">{t("nudges.description")}</p>
        <div className="flex items-center justify-between">
          <Label className="text-xs">{t("nudges.enabled")}</Label>
          <Switch
            checked={nudges.enabled !== false}
            onCheckedChange={(v) => patchNudges({ enabled: v })}
            data-testid="nudges-enabled"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">{t("nudges.maxPerMemberPerHour")}</Label>
          <Input
            type="number"
            min={0}
            max={20}
            value={nudges.maxPerMemberPerHour ?? DEFAULT_NUDGES.maxPerMemberPerHour}
            onChange={(e) =>
              patchNudges({ maxPerMemberPerHour: clamp(Number(e.target.value), 0, 20) })
            }
            className="h-8 text-xs"
            disabled={nudges.enabled === false}
            data-testid="nudges-max-per-hour"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs">{t("nudges.busySignalWindowMs")}</Label>
          <Input
            type="number"
            min={0}
            max={600_000}
            step={1_000}
            value={nudges.busySignalWindowMs ?? DEFAULT_NUDGES.busySignalWindowMs}
            onChange={(e) =>
              patchNudges({ busySignalWindowMs: clamp(Number(e.target.value), 0, 600_000) })
            }
            className="h-8 text-xs"
            disabled={nudges.enabled === false}
            data-testid="nudges-busy-window"
          />
          <p className="text-[11px] text-muted-foreground">{t("nudges.busySignalHint")}</p>
        </div>
      </div>

      {/* Long results in brief (ADR-0278) */}
      <div className="space-y-2">
        <p className="text-xs font-medium">{t("longResults.heading")}</p>
        <p className="text-[11px] text-muted-foreground">{t("longResults.description")}</p>
        <div className="flex items-center justify-between">
          <Label htmlFor="governance-long-results" className="text-xs">
            {t("longResults.brief")}
          </Label>
          <Switch
            id="governance-long-results"
            checked={team.config.longResults === "brief"}
            onCheckedChange={(v) => patchConfig({ longResults: v ? "brief" : "whole" })}
          />
        </div>
      </div>

      <ConfirmActionDialog
        open={pendingCritical !== null}
        onOpenChange={(open) => {
          if (!open) setPendingCritical(null)
        }}
        title={tConfirm("onCritical.title")}
        description={tConfirm("onCritical.description")}
        confirmLabel={tConfirm("confirmLabel")}
        cancelLabel={tConfirm("cancelLabel")}
        tone="warning"
        onConfirm={() => {
          if (pendingCritical) applyOnCritical(pendingCritical)
          setPendingCritical(null)
        }}
      />
    </Card>
  )
}
