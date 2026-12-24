"use client"

/**
 * The decision form for a pending Squad review (ADR-0169).
 *
 * One form per review kind, rendered from the interrupt's `reviewKind` and
 * its structured `subject`, never from runtime-authored text. What it submits
 * is the typed `SquadReviewDecision` the control gate validates, so a budget
 * amount cannot reach a deadlock gate and a legacy run cannot be asked to
 * retry.
 *
 * Free text (plan feedback) is the only unstructured field. It travels on the
 * control command, is PII-redacted by the gate before it is stored, and never
 * enters the run journal.
 */

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"

import { DecisionCallout } from "@/components/shared/decision-dialog-shell"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
} from "@/components/ui/field"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Textarea } from "@/components/ui/textarea"
import { isWellFormedSquadReviewDecision } from "@/lib/execution/squad-review-decision"
import { getDb } from "@/lib/db/schema"
import { useNowTicker } from "@/hooks/fleet/use-now-ticker"
import { deriveSquadChildStop } from "@/lib/squads/squad/squad-stop-status"
import type {
  ExecutionRunInterrupt,
  SquadReviewDecision,
  SquadReviewKind,
  TeamRecoveryChoice,
} from "@cognia/plugin-contract/types/execution/run"
import { DecisionDeck } from "./decision-deck"

export interface SquadReviewFormProps {
  interrupt: Pick<ExecutionRunInterrupt, "id" | "reviewKind" | "subject" | "expiresAt">
  busy?: boolean
  onDecide: (action: "approve" | "deny", decision: SquadReviewDecision | undefined) => void
}

/** Ending the run is not among them: that is what the form's other button does. */
const RECOVERY_CHOICES = ["retry_same_host", "retry_host", "restart_run"] as const
type OfferedRecovery = (typeof RECOVERY_CHOICES)[number]

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []
}

/** Which review kinds this form can render. Exported so the pane can gate on it. */
export function isRenderableSquadReview(
  interrupt: Pick<ExecutionRunInterrupt, "reviewKind">
): interrupt is Pick<ExecutionRunInterrupt, "reviewKind"> & { reviewKind: SquadReviewKind } {
  return interrupt.reviewKind !== undefined
}

export function SquadReviewForm({ interrupt, busy = false, onDecide }: SquadReviewFormProps) {
  const t = useTranslations("agentRuns.review")
  const tStatus = useTranslations("agentTeamsWorkspace.operations.status")
  const now = useNowTicker()
  const kind = interrupt.reviewKind
  const subject = (interrupt.subject ?? {}) as Record<string, unknown>
  const uncertainChildIds = stringList(subject.uncertainChildIds)
  const childIdsKey = JSON.stringify(uncertainChildIds)
  const recoveryChildren = useLiveQuery(
    async () =>
      kind === "team_recovery" ? getDb().agentTeamChildRuns.bulkGet(uncertainChildIds) : [],
    [kind, childIdsKey]
  )
  const retryBlocked =
    kind === "team_recovery" &&
    uncertainChildIds.some((_id, index) => {
      const child = recoveryChildren?.[index]
      return !child || !deriveSquadChildStop(child, now).proof
    })

  const [feedback, setFeedback] = useState("")
  const [extraTokens, setExtraTokens] = useState("50000")
  const [teammateIds, setTeammateIds] = useState<string[]>([])
  const [resetAll, setResetAll] = useState(false)
  const [repair, setRepair] = useState<"rejoin" | "skip">("rejoin")
  const [picked, setPicked] = useState<OfferedRecovery | undefined>(undefined)
  const [hostRef, setHostRef] = useState("")

  if (!kind) return null

  const offeredChoices = stringList(subject.choices) as TeamRecoveryChoice[]
  const choices = RECOVERY_CHOICES.filter(
    (c) => offeredChoices.length === 0 || offeredChoices.includes(c)
  )
  // The only way on needs no picking.
  const choice = picked ?? (choices.length === 1 ? choices[0] : undefined)

  const decision = (): SquadReviewDecision | undefined => {
    switch (kind) {
      case "plan":
        return feedback.trim() ? { kind, feedback: feedback.trim() } : { kind }
      case "capability_audit":
        return { kind }
      case "budget_extension":
        return { kind, extraTokens: Number.parseInt(extraTokens, 10) }
      case "deadlock":
        return resetAll ? { kind, resetAll: true } : { kind, teammateIds }
      case "teammate_repair":
        return { kind, action: repair }
      case "replan":
        return { kind }
      case "team_recovery":
        return choice
          ? { kind, choice, ...(choice === "retry_host" ? { hostRef: hostRef.trim() } : {}) }
          : undefined
    }
  }
  const approveDecision = decision()
  const canApprove =
    approveDecision !== undefined &&
    isWellFormedSquadReviewDecision(approveDecision) &&
    !(retryBlocked && (choice === "retry_host" || choice === "retry_same_host"))
  const deadlockTeammates = stringList(subject.teammateIds)
  const missingCapabilities = stringList(subject.missingCapabilities)

  return (
    <DecisionDeck
      title={t(`kinds.${kind}.title`)}
      description={
        <>
          {t(`kinds.${kind}.description`)}
          {typeof subject.reason === "string" && (
            <p className="text-foreground">
              {t("recovery.reason", { reason: t(`recovery.reasons.${subject.reason}`) })}
            </p>
          )}
        </>
      }
      onSubmit={() => {
        if (canApprove) onDecide("approve", approveDecision)
      }}
      data-testid="squad-review-form"
      data-review-kind={kind}
      actions={
        <>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            disabled={busy}
            onClick={() =>
              onDecide(
                "deny",
                kind === "plan" && feedback.trim() ? { kind, feedback: feedback.trim() } : undefined
              )
            }
          >
            {t(`kinds.${kind}.deny`)}
          </Button>
          <Button type="submit" size="sm" disabled={busy || !canApprove}>
            {t(`kinds.${kind}.approve`)}
          </Button>
        </>
      }
    >
      {kind === "plan" && (
        <Textarea
          value={feedback}
          onChange={(event) => setFeedback(event.target.value)}
          placeholder={t("plan.feedbackPlaceholder")}
          aria-label={t("plan.feedbackLabel")}
          rows={3}
        />
      )}

      {kind === "capability_audit" && missingCapabilities.length > 0 && (
        <ul className="list-disc pl-5 text-xs" aria-label={t("capabilityAudit.missingLabel")}>
          {missingCapabilities.map((id) => (
            <li key={id} className="font-mono">
              {id}
            </li>
          ))}
        </ul>
      )}

      {kind === "budget_extension" && (
        <div className="flex items-center gap-2">
          <Label htmlFor={`${interrupt.id}-tokens`} className="text-xs">
            {t("budget.extraTokensLabel")}
          </Label>
          <Input
            id={`${interrupt.id}-tokens`}
            type="number"
            min={1}
            inputMode="numeric"
            value={extraTokens}
            onChange={(event) => setExtraTokens(event.target.value)}
            className="h-8 w-32 text-sm"
          />
        </div>
      )}

      {kind === "deadlock" && (
        <div className="flex flex-col gap-2">
          <label className="flex items-center gap-2 text-xs">
            <Checkbox
              checked={resetAll}
              onCheckedChange={(checked) => setResetAll(checked === true)}
              aria-label={t("deadlock.resetAll")}
            />
            {t("deadlock.resetAll")}
          </label>
          {!resetAll && deadlockTeammates.length > 0 && (
            <div className="flex flex-col gap-1 pl-1" role="group" aria-label={t("deadlock.pick")}>
              {deadlockTeammates.map((id) => (
                <label key={id} className="flex items-center gap-2 text-xs">
                  <Checkbox
                    checked={teammateIds.includes(id)}
                    onCheckedChange={(checked) =>
                      setTeammateIds((current) =>
                        checked === true
                          ? [...current, id]
                          : current.filter((entry) => entry !== id)
                      )
                    }
                    aria-label={id}
                  />
                  <span className="font-mono">{id}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      )}

      {kind === "teammate_repair" && (
        <ChoiceCards
          id={interrupt.id}
          label={t("teammateRepair.label")}
          value={repair}
          onChange={setRepair}
          options={(["rejoin", "skip"] as const).map((value) => ({
            value,
            title: t(`teammateRepair.${value}`),
          }))}
        />
      )}

      {kind === "team_recovery" && (
        <div className="flex flex-col gap-3">
          {uncertainChildIds.map((id, index) => {
            const child = recoveryChildren?.[index]
            const stop = child ? deriveSquadChildStop(child, now) : undefined
            return (
              <div
                key={id}
                className="flex flex-wrap gap-x-3 gap-y-0.5 rounded-md bg-muted/60 px-2.5 py-2 text-xs"
              >
                <p className="font-mono">{id}</p>
                {child && stop ? (
                  <>
                    <p>{t("recovery.attempt", { value: child.attempt })}</p>
                    <p>
                      {t("recovery.attemptStatus", {
                        value: stop.controlLost
                          ? t("recovery.stop.controlLost")
                          : tStatus(child.status),
                      })}
                    </p>
                    <p>
                      {t(`recovery.stop.${stop.state}`)} ·{" "}
                      {stop.proof
                        ? t(`recovery.stop.proof.${stop.proof.kind}`)
                        : t("recovery.stop.noProof")}
                    </p>
                    <p>{t("recovery.epoch", { value: child.dispatchEpoch ?? 0 })}</p>
                    <p>{t("recovery.host", { value: child.hostRef ?? t("recovery.localHost") })}</p>
                  </>
                ) : (
                  <p>{t("recovery.detailsUnavailable")}</p>
                )}
              </div>
            )
          })}
          {retryBlocked ? (
            <DecisionCallout>
              <p id={`${interrupt.id}-retry-blocked`}>{t("recovery.stop.retryBlocked")}</p>
            </DecisionCallout>
          ) : null}
          {choices.length > 0 && (
            <ChoiceCards
              id={interrupt.id}
              label={t("recovery.label")}
              value={choice}
              onChange={setPicked}
              options={choices.map((value) => ({
                value,
                title: t(`recovery.choices.${value}`),
                hint: t(`recovery.hints.${value}`),
                ...(retryBlocked && value !== "restart_run"
                  ? { blockedBy: `${interrupt.id}-retry-blocked` }
                  : {}),
              }))}
            />
          )}
          {choice === "retry_host" && (
            <Input
              value={hostRef}
              onChange={(event) => setHostRef(event.target.value)}
              placeholder={t("recovery.hostRefPlaceholder")}
              aria-label={t("recovery.hostRefPlaceholder")}
              className="h-8 text-sm"
            />
          )}
        </div>
      )}
    </DecisionDeck>
  )
}

/** One answer out of a few, each with what follows from it. */
function ChoiceCards<T extends string>({
  id,
  label,
  value,
  onChange,
  options,
}: {
  id: string
  label: string
  value: T | undefined
  onChange: (value: T) => void
  options: readonly {
    value: T
    title: string
    hint?: string
    /** The element that says why this one cannot be picked now. */
    blockedBy?: string
  }[]
}) {
  return (
    <RadioGroup
      value={value ?? ""}
      onValueChange={(next) => onChange(next as T)}
      aria-label={label}
      className="grid grid-cols-[repeat(auto-fit,minmax(min(13rem,100%),1fr))] gap-2"
    >
      {options.map(({ value: option, title, hint, blockedBy }) => (
        <FieldLabel
          key={option}
          htmlFor={`${id}-${option}`}
          className="cursor-pointer hover:bg-accent/50 has-[>[data-slot=field]]:rounded-lg has-[>[data-disabled=true]]:cursor-not-allowed has-[>[data-disabled=true]]:hover:bg-transparent [&>*]:data-[slot=field]:p-3"
        >
          <Field orientation="horizontal" data-disabled={blockedBy ? "true" : undefined}>
            <RadioGroupItem
              id={`${id}-${option}`}
              value={option}
              aria-label={title}
              disabled={blockedBy !== undefined}
              aria-describedby={blockedBy}
            />
            <FieldContent className="gap-0.5">
              <FieldTitle className="text-[13px]">{title}</FieldTitle>
              {hint && <FieldDescription className="text-xs">{hint}</FieldDescription>}
            </FieldContent>
          </Field>
        </FieldLabel>
      ))}
    </RadioGroup>
  )
}
