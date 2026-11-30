"use client"

/**
 * The delivery decision dialog (ADR-0264 §4), mounted once at the root.
 *
 * A plugin's view asks for it through `requestDeliveryDecisionAnswer`
 * (`ctx.deliveryDecisions.open`) when a person clicks a decision there. It
 * reads the decision live, from the Host when one is active, and answers it
 * through the same run control gate as the cockpit, so the answer is the
 * person's, checked against the revision they saw, and journalled like any
 * approval. A decision someone else already answered reads as unavailable.
 */

import { useEffect, useState } from "react"
import Link from "next/link"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useHostProfile } from "@/hooks/use-host-profile"
import { useExecutionRunDetail } from "@/hooks/agent-runs/use-execution-run-detail"
import {
  onDeliveryDecisionRequest,
  type DeliveryDecisionRequest,
} from "@/lib/execution/delivery-decision-request"
import { dispatchRunControl, type RunControlOutcome } from "@/lib/execution/run-control-dispatch"
import type { DeliveryDecisionAnswer } from "@/types/execution/run"

import { DeliveryDecisionForm, isPendingDeliveryDecision } from "./delivery-decision-form"

export function DeliveryDecisionDialogHost() {
  const [request, setRequest] = useState<DeliveryDecisionRequest | null>(null)
  useEffect(() => onDeliveryDecisionRequest(setRequest), [])
  return (
    <Dialog open={request !== null} onOpenChange={(open) => !open && setRequest(null)}>
      {request && (
        <DeliveryDecisionDialogBody
          key={`${request.runId}:${request.interruptId}`}
          request={request}
          onClose={() => setRequest(null)}
        />
      )}
    </Dialog>
  )
}

function DeliveryDecisionDialogBody({
  request,
  onClose,
}: {
  request: DeliveryDecisionRequest
  onClose: () => void
}) {
  const t = useTranslations("agentRuns.deliveryDecisionDialog")
  const tOutcome = useTranslations("agentRuns.outcome")
  const hostProfile = useHostProfile()
  const { run, interrupts, isLoading } = useExecutionRunDetail(request.runId)
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<RunControlOutcome | null>(null)
  const interrupt = interrupts.find((row) => row.id === request.interruptId)
  const pending = interrupt && isPendingDeliveryDecision(interrupt) ? interrupt : undefined

  const decide = async (action: "approve" | "deny", answer: DeliveryDecisionAnswer) => {
    if (!run || !pending) return
    setBusy(true)
    try {
      setOutcome(
        await dispatchRunControl({
          runId: run.id,
          action,
          surface: "delivery-decision-dialog",
          hostProfile,
          reviewedRun: run,
          interruptId: pending.id,
          deliveryAnswer: answer,
        })
      )
    } finally {
      setBusy(false)
    }
  }

  const answered = outcome?.accepted === true
  return (
    <DialogContent className="sm:max-w-lg" data-testid="delivery-decision-dialog">
      <DialogHeader>
        <DialogTitle>{t("title")}</DialogTitle>
        <DialogDescription>{t("description")}</DialogDescription>
      </DialogHeader>

      {answered ? (
        <p role="status" className="text-sm">
          {t("answered")}
        </p>
      ) : isLoading && !interrupt ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t("loading")}
        </p>
      ) : pending ? (
        <DeliveryDecisionForm
          interrupt={pending}
          busy={busy}
          onDecide={(action, answer) => void decide(action, answer)}
        />
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          {t("unavailable")}
        </p>
      )}

      {outcome && !outcome.accepted && outcome.reason && (
        <p role="alert" className="text-sm text-destructive">
          {tOutcome(outcome.reason)}
        </p>
      )}

      <DialogFooter>
        <Button asChild variant="ghost" size="sm">
          <Link href={`/agent-runs?run=${encodeURIComponent(request.runId)}`} onClick={onClose}>
            {t("openRun")}
          </Link>
        </Button>
        <Button variant="outline" size="sm" onClick={onClose}>
          {t("close")}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}
