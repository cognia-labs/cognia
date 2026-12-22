"use client"

/**
 * The answer form for a pending delivery decision (ADR-0264 §4).
 *
 * A delivery asks a person a clarification, a plan, an acceptance, a
 * takeover or a recovery choice. The answer is approve, revise (saying what
 * should change) or reject, and it travels as the typed
 * `RunControlCommand.deliveryAnswer` the control gate checks, with `approve`
 * or `deny`. Reject ends a delivery, so it asks for a second press.
 *
 * The question is the requester's own text (redacted when it was stored);
 * everything around it comes from the decision's kind. The revise text is
 * redacted by the host before it is stored and never enters the run journal.
 */

import { useState, type ReactNode } from "react"
import Link from "next/link"
import { useFormatter, useNow, useTranslations } from "next-intl"

import {
  DecisionCallout,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionPill,
} from "@/components/shared/decision-dialog-shell"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import { DELIVERY_DECISION_TEXT_MAX } from "@/lib/execution/delivery-decision-answer"
import { issueHref } from "@/lib/issues/hrefs"
import type {
  DeliveryDecision,
  DeliveryDecisionAnswer,
  ExecutionRunInterrupt,
} from "@cognia/plugin-contract/types/execution/run"

export type DeliveryDecisionFormInterrupt = Pick<
  ExecutionRunInterrupt,
  "id" | "type" | "title" | "status" | "expiresAt"
> & { deliveryDecision: DeliveryDecision }

/** Whether `interrupt` is a delivery decision still waiting for a person. */
export function isPendingDeliveryDecision(
  interrupt: Pick<ExecutionRunInterrupt, "type" | "status" | "deliveryDecision">
): interrupt is Pick<ExecutionRunInterrupt, "type" | "status"> & {
  deliveryDecision: DeliveryDecision
} {
  return (
    interrupt.type === "delivery_decision" &&
    interrupt.status === "pending" &&
    interrupt.deliveryDecision !== undefined
  )
}

export interface DeliveryDecisionFormProps {
  interrupt: DeliveryDecisionFormInterrupt
  busy?: boolean
  /**
   * When rendered inside `DeliveryDecisionDialogHost`, splits the form body
   * and actions into the dialog's single `DecisionDialogBody` +
   * `DecisionDialogFooter` (zero double borders or stacked double footers).
   */
  embedded?: boolean
  /** Quiet leading controls (e.g. Open Run / Close) placed on the left of the embedded footer. */
  footerLeading?: ReactNode
  /** Optional inline alert shown at the bottom of the embedded body. */
  alertSlot?: ReactNode
  onDecide: (action: "approve" | "deny", answer: DeliveryDecisionAnswer) => void
}

export function DeliveryDecisionForm({
  interrupt,
  busy = false,
  embedded = false,
  footerLeading,
  alertSlot,
  onDecide,
}: DeliveryDecisionFormProps) {
  const t = useTranslations("agentRuns.deliveryDecision")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const [text, setText] = useState("")
  const [confirmingReject, setConfirmingReject] = useState(false)
  const { kind, scope } = interrupt.deliveryDecision
  const overdue = now.getTime() > interrupt.expiresAt
  const when = format.relativeTime(interrupt.expiresAt, now)
  const trimmed = text.trim()
  const textId = `delivery-decision-text-${interrupt.id}`

  const fields = (
    <>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">{t(`kinds.${kind}.title`)}</p>
          <p className="text-xs text-muted-foreground">{t(`kinds.${kind}.description`)}</p>
        </div>
        <DecisionPill tone={overdue ? "danger" : "warning"} className="shrink-0">
          {overdue ? t("overdue", { when }) : t("due", { when })}
        </DecisionPill>
      </div>

      <p className="whitespace-pre-wrap break-words rounded-lg bg-muted/70 p-3 text-sm leading-relaxed">
        {interrupt.title}
      </p>

      {scope?.opinions ? (
        <DecisionCallout data-testid="delivery-decision-opinions">
          <p>
            {t(scope.renews ? "opinionsAfterApproval" : "opinionsWhileWaiting", {
              count: scope.opinions,
            })}
          </p>
          {scope.issueId ? (
            <Link
              href={issueHref(scope.issueId)}
              className="mt-1 inline-block font-medium underline underline-offset-2"
            >
              {t("openIssue")}
            </Link>
          ) : null}
        </DecisionCallout>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <Label htmlFor={textId}>{t(`kinds.${kind}.textLabel`)}</Label>
        <Textarea
          id={textId}
          value={text}
          maxLength={DELIVERY_DECISION_TEXT_MAX}
          rows={3}
          disabled={busy}
          onChange={(event) => setText(event.target.value)}
        />
        <p className="text-xs text-muted-foreground">{t("textHint")}</p>
      </div>
      {alertSlot}
    </>
  )

  const actions = (
    <>
      {confirmingReject ? (
        <>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setConfirmingReject(false)}
          >
            {t("cancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => {
              setConfirmingReject(false)
              onDecide("deny", { outcome: "reject" })
            }}
          >
            {t("confirmReject", { action: t(`kinds.${kind}.reject`) })}
          </Button>
        </>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="text-destructive hover:text-destructive"
          disabled={busy}
          onClick={() => setConfirmingReject(true)}
        >
          {t(`kinds.${kind}.reject`)}
        </Button>
      )}
      <Button type="submit" size="sm" variant="outline" disabled={busy || !trimmed}>
        {t(`kinds.${kind}.revise`)}
      </Button>
      <Button
        type="button"
        size="sm"
        disabled={busy}
        onClick={() => onDecide("approve", { outcome: "approve" })}
      >
        {t(`kinds.${kind}.approve`)}
      </Button>
    </>
  )

  if (embedded) {
    return (
      <form
        className="flex min-h-0 flex-1 flex-col text-sm"
        aria-label={t("regionLabel")}
        data-testid="delivery-decision-form"
        data-decision-kind={kind}
        onSubmit={(event) => {
          event.preventDefault()
          if (trimmed) onDecide("deny", { outcome: "revise", text: trimmed })
        }}
      >
        <DecisionDialogBody>{fields}</DecisionDialogBody>
        <DecisionDialogFooter leading={footerLeading}>{actions}</DecisionDialogFooter>
      </form>
    )
  }

  return (
    <form
      className={cn("flex flex-col gap-3 rounded-xl bg-card p-3.5 text-sm shadow-(--card-shadow)")}
      aria-label={t("regionLabel")}
      data-testid="delivery-decision-form"
      data-decision-kind={kind}
      onSubmit={(event) => {
        event.preventDefault()
        if (trimmed) onDecide("deny", { outcome: "revise", text: trimmed })
      }}
    >
      {fields}
      <div className="flex flex-wrap justify-end gap-2">{actions}</div>
    </form>
  )
}
