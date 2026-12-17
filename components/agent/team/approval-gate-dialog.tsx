"use client"

/**
 * ApprovalGateDialog — shared modal for the four ADR-0022 HITL gate variants.
 *
 * One component per `gateType`: budget / deadlock / plan / teammate_fix /
 * replan / capability_audit, plus the ADR-0045 `plan_step` variant (a plan's
 * own `approval_gate` step). The component does NOT call approval-bus
 * directly; callers thread approve / reject handlers (see `decidePendingGate`)
 * so the dialog stays presentation-only.
 *
 * `plan_step` is the only variant that collects reject feedback inline: the
 * text becomes the step's failure reason in the plan event log, so "why" has
 * to be capturable at the moment of rejection.
 *
 * The header carries THREE identity signals, because the dialog is mounted at
 * the app root and can therefore appear over any surface: the producer's own
 * `title`, the gate kind, and the scope id. It used to show only the gate kind,
 * so two budget gates opened by two different runs rendered as the same modal
 * and the operator had no way to tell which one they were releasing.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ShieldAlertIcon } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionPill,
} from "@/components/shared/decision-dialog-shell"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import { Checkbox } from "@/components/ui/checkbox"

export type ApprovalGateType =
  "budget" | "deadlock" | "plan" | "teammate_fix" | "replan" | "capability_audit" | "plan_step"

/**
 * Maps a `gateType` to its i18n namespace under `agentTeam.approvalGate`.
 * `teammate_fix` uses the camelCase `teammateFix` key (the message catalog is
 * camelCased), so a direct `${gateType}.title` lookup would miss.
 */
const GATE_I18N_KEY: Record<ApprovalGateType, string> = {
  budget: "budget",
  deadlock: "deadlock",
  plan: "plan",
  teammate_fix: "teammateFix",
  replan: "replan",
  capability_audit: "capabilityAudit",
  plan_step: "planStep",
}

export interface ApprovalGateDialogProps {
  open: boolean
  onClose: () => void
  gateType: ApprovalGateType
  /**
   * Producer-authored headline for THIS gate (`PendingGate.title`), e.g. the
   * blocked plan step's name. Falls back to the gate-kind title when absent —
   * which is all the dialog used to show, so two different budget gates were
   * indistinguishable on screen.
   */
  title?: string
  /**
   * Scope identifier the approve/reject binds to (`ApprovalKey.id` — a run id,
   * a teammate id, or a plan-step id). Rendered so the operator can see WHAT
   * they are releasing; the caller still owns the actual binding.
   */
  scopeId: string
  body?: string
  onApprove: (payload?: unknown) => void
  onReject: (feedback?: string) => void
  /** For deadlock gate: list of currently-quarantined teammate ids. */
  quarantinedTeammates?: Array<{ id: string; name: string }>
}

export function ApprovalGateDialog(props: ApprovalGateDialogProps): React.ReactElement | null {
  const t = useTranslations("agentTeam.approvalGate")
  const [extraTokens, setExtraTokens] = useState<string>("")
  const [resetAll, setResetAll] = useState<boolean>(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [feedback, setFeedback] = useState<string>("")

  if (!props.open) return null

  const i18nKey = GATE_I18N_KEY[props.gateType]

  const handleApprove = (): void => {
    switch (props.gateType) {
      case "budget":
        props.onApprove({ extraTokens: Number.parseInt(extraTokens || "0", 10) })
        return
      case "deadlock":
        props.onApprove(resetAll ? { resetAll: true } : { teammateIds: [...selected] })
        return
      case "teammate_fix":
        props.onApprove({ action: "rejoin" })
        return
      case "plan":
      case "replan":
      case "capability_audit":
      case "plan_step":
        // Approve applies the lead's proposed re-plan / runs with the stale
        // capabilities as-is / releases the blocked plan step; reject
        // continues the original plan / cancels the run. No edit payload.
        props.onApprove()
        return
    }
  }

  const tone = props.gateType === "deadlock" ? "danger" : "warning"

  return (
    <Dialog open={props.open} onOpenChange={(open) => !open && props.onClose()}>
      <DialogContent className={DECISION_DIALOG_CONTENT_CLASS}>
        <DecisionDialogHeader
          tone={tone}
          icon={<ShieldAlertIcon />}
          badge={
            props.title ? (
              <DecisionPill tone={tone} data-testid="approval-gate-kind">
                {t(`${i18nKey}.title`)}
              </DecisionPill>
            ) : null
          }
          meta={
            <DecisionPill mono data-testid="approval-gate-scope">
              {t("scopeLabel", { id: props.scopeId })}
            </DecisionPill>
          }
        >
          <DialogTitle
            className="text-[15px] leading-snug font-semibold"
            data-testid="approval-gate-title"
          >
            {props.title || t(`${i18nKey}.title`)}
          </DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {props.body ?? t(`${i18nKey}.body`)}
          </DialogDescription>
        </DecisionDialogHeader>

        {(props.gateType === "budget" ||
          props.gateType === "plan_step" ||
          props.gateType === "deadlock") && (
          <DecisionDialogBody>
            {props.gateType === "budget" && (
              <div className="space-y-2 rounded-lg bg-muted/70 p-3">
                <Label htmlFor="extra-tokens" className="text-xs font-medium">
                  {t("budget.extraTokensLabel")}
                </Label>
                <Input
                  id="extra-tokens"
                  type="number"
                  min={0}
                  placeholder={t("budget.extraTokensPlaceholder")}
                  value={extraTokens}
                  onChange={(e) => setExtraTokens(e.target.value)}
                />
              </div>
            )}
            {props.gateType === "plan_step" && (
              <div className="space-y-2">
                <Label htmlFor="plan-step-feedback" className="text-xs font-medium">
                  {t("planStep.feedbackLabel")}
                </Label>
                <Textarea
                  id="plan-step-feedback"
                  rows={2}
                  placeholder={t("planStep.feedbackPlaceholder")}
                  value={feedback}
                  onChange={(e) => setFeedback(e.target.value)}
                  data-testid="plan-step-gate-feedback"
                />
              </div>
            )}
            {props.gateType === "deadlock" && (
              <div className="space-y-2">
                <label
                  htmlFor="reset-all"
                  className="flex cursor-pointer items-center gap-2 rounded-lg bg-muted/70 px-3 py-2 text-sm"
                >
                  <Checkbox
                    id="reset-all"
                    checked={resetAll}
                    onCheckedChange={(c) => setResetAll(c === true)}
                  />
                  <span>{t("deadlock.resetAll")}</span>
                </label>
                {!resetAll &&
                  props.quarantinedTeammates &&
                  props.quarantinedTeammates.length > 0 && (
                    <div className="space-y-1.5">
                      <span className="text-xs font-medium text-muted-foreground">
                        {t("deadlock.resetSelected")}
                      </span>
                      {props.quarantinedTeammates.map((tm) => (
                        <label
                          key={tm.id}
                          htmlFor={`tm-${tm.id}`}
                          className="flex cursor-pointer items-center gap-2 rounded-lg bg-muted/70 px-3 py-2 text-sm"
                        >
                          <Checkbox
                            id={`tm-${tm.id}`}
                            checked={selected.has(tm.id)}
                            onCheckedChange={(c) => {
                              const next = new Set(selected)
                              if (c === true) next.add(tm.id)
                              else next.delete(tm.id)
                              setSelected(next)
                            }}
                          />
                          <span>{tm.name}</span>
                        </label>
                      ))}
                    </div>
                  )}
              </div>
            )}
          </DecisionDialogBody>
        )}

        <DecisionDialogFooter>
          <Button
            variant="outline"
            className="text-destructive hover:text-destructive"
            onClick={() => props.onReject(feedback.trim() || undefined)}
          >
            {props.gateType === "capability_audit" ? t("capabilityAudit.rejectLabel") : t("reject")}
          </Button>
          <Button onClick={handleApprove}>
            {props.gateType === "capability_audit"
              ? t("capabilityAudit.approveLabel")
              : t("approve")}
          </Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
