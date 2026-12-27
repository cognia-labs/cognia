"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { AlertTriangleIcon, ArrowRightLeftIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionCallout,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
} from "@/components/shared/decision-dialog-shell"
import { getDb } from "@/lib/db/schema"
import {
  getThreadHandoffReceiver,
  subscribeThreadHandoffReceiver,
} from "@/lib/thread-handoff/receiver"
import {
  completeInboundThreadHandoff,
  declineInboundThreadHandoff,
  prepareInboundThreadHandoff,
  resumeAcceptedThreadHandoff,
  ThreadHandoffWithdrawnError,
  type PreparedInboundThreadHandoff,
} from "@/lib/thread-handoff/standalone-receiver"
import type { ThreadHandoffTicket } from "@cognia/agent-config-types/thread-handoff"

export interface ThreadHandoffInboundPromptProps {
  prepared?: PreparedInboundThreadHandoff | null
  recovery?: ThreadHandoffTicket | null
  busy?: boolean
  failed?: boolean
  onAccept: () => void
  onDecline?: () => void
}

export function ThreadHandoffInboundPrompt({
  prepared,
  recovery,
  busy = false,
  failed = false,
  onAccept,
  onDecline,
}: ThreadHandoffInboundPromptProps) {
  const t = useTranslations("threadHandoff.inbound")
  const ticket = prepared?.ticket ?? recovery
  if (!ticket) return null
  const blockers = prepared?.preflight.blockers ?? []
  const blocked = prepared ? !prepared.preflight.ok : false
  const degraded = blockers.filter((blocker) => blocker.severity === "degraded")

  return (
    <Dialog open onOpenChange={() => undefined}>
      <DialogContent showCloseButton={false} className={DECISION_DIALOG_CONTENT_CLASS}>
        <DecisionDialogHeader tone="info" icon={<ArrowRightLeftIcon />}>
          <DialogTitle className="text-[15px] leading-snug font-semibold">
            {recovery ? t("recoveryTitle") : t("title")}
          </DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {recovery
              ? t("recoveryDescription", { title: ticket.source.title })
              : t("description", { title: ticket.source.title })}
          </DialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          <DecisionCallout tone="info">{t("permissionReset")}</DecisionCallout>
          {/* Only a preflight can report a downgrade. The recovery path has no
              `prepared`, and comparing its absent fidelity against the ticket's
              rendered this warning on every resume with an undefined value. */}
          {prepared && prepared.preflight.achievableFidelity !== ticket.continuation.fidelity ? (
            <DecisionCallout tone="warning">
              {t("fidelityLoss", { fidelity: prepared.preflight.achievableFidelity })}
            </DecisionCallout>
          ) : null}
          {blockers.length > 0 ? (
            <ul
              className="space-y-1.5 rounded-lg bg-muted/70 p-3 text-xs"
              aria-label={t("blockersLabel")}
            >
              {blockers.map((blocker) => (
                <li key={`${blocker.kind}:${blocker.ref}`} className="flex items-start gap-2">
                  <AlertTriangleIcon
                    className={
                      blocker.severity === "blocking"
                        ? "mt-0.5 size-3.5 shrink-0 text-destructive"
                        : "mt-0.5 size-3.5 shrink-0 text-warning-ink"
                    }
                    aria-hidden
                  />
                  <span>{t(`blocker.${blocker.kind}`, { ref: blocker.ref })}</span>
                </li>
              ))}
            </ul>
          ) : null}
          {degraded.length > 0 ? (
            <p className="text-xs text-muted-foreground">{t("degradedHint")}</p>
          ) : null}
          {failed ? (
            <DecisionCallout tone="danger" role="alert">
              {t("failed")}
            </DecisionCallout>
          ) : null}
        </DecisionDialogBody>

        <DecisionDialogFooter>
          {onDecline ? (
            <Button variant="outline" disabled={busy} onClick={onDecline}>
              {t("decline")}
            </Button>
          ) : null}
          <Button disabled={busy || blocked} onClick={onAccept}>
            {busy ? t("working") : recovery ? t("resume") : t("accept")}
          </Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function ThreadHandoffInboundPromptProvider() {
  const t = useTranslations("threadHandoff.inbound")
  const receiver = useSyncExternalStore(
    subscribeThreadHandoffReceiver,
    getThreadHandoffReceiver,
    () => null
  )
  const [prepared, setPrepared] = useState<PreparedInboundThreadHandoff | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const actionInFlightRef = useRef(false)
  const recoveryTickets = useLiveQuery(
    () =>
      getDb()
        .threadHandoffTickets.filter(
          (ticket) => ticket.role === "target" && ticket.state === "accepted"
        )
        .toArray(),
    []
  )
  const recovery = useMemo(
    () =>
      recoveryTickets
        ? ([...recoveryTickets].sort((left, right) => right.updatedAt - left.updatedAt)[0] ?? null)
        : null,
    [recoveryTickets]
  )
  // Always prioritize an interrupted `accepted` recovery ticket over a new
  // prepared offer and keep `prepared` and `recovery` strictly mutually
  // exclusive so two different tickets can never mix their UI/actions (ADV07).
  const matchingRecovery = useMemo(
    () =>
      prepared
        ? (recoveryTickets?.find((ticket) => ticket.ticketId === prepared.ticket.ticketId) ?? null)
        : null,
    [prepared, recoveryTickets]
  )
  const activeRecovery = matchingRecovery ?? recovery
  const activePrepared = activeRecovery ? null : prepared

  useEffect(() => {
    if (!receiver) return
    return receiver.onOffer((frame) => {
      void prepareInboundThreadHandoff(frame, receiver.deviceId)
        .then((next) => {
          if (!next) return
          // The Host repeats an offer until it is answered. The one on screen
          // keeps its place, with whatever the person has read or tried.
          setPrepared((shown) => (shown?.ticket.ticketId === next.ticket.ticketId ? shown : next))
        })
        // Not on screen, so there is nothing to report on. The Host repeats it.
        .catch(() => undefined)
    })
  }, [receiver])

  /** A handoff the other device took back is over; everything else can be tried again. */
  const settleFailure = (error: unknown) => {
    if (error instanceof ThreadHandoffWithdrawnError) {
      setPrepared(null)
      toast.info(t("withdrawn"))
      return
    }
    setFailed(true)
  }

  const accept = async () => {
    if (actionInFlightRef.current) return
    actionInFlightRef.current = true
    setBusy(true)
    setFailed(false)
    try {
      if (activePrepared) {
        const persisted = await getDb().threadHandoffTickets.get([
          activePrepared.ticket.ticketId,
          "target",
        ])
        if (persisted?.state === "accepted") {
          await resumeAcceptedThreadHandoff(persisted)
        } else if (persisted?.state !== "committed") {
          await completeInboundThreadHandoff(activePrepared)
        }
        setPrepared(null)
      } else if (activeRecovery) {
        await resumeAcceptedThreadHandoff(activeRecovery)
        if (prepared?.ticket.ticketId === activeRecovery.ticketId) {
          setPrepared(null)
        }
      }
    } catch (error) {
      settleFailure(error)
    } finally {
      actionInFlightRef.current = false
      setBusy(false)
    }
  }

  const handleDecline = async () => {
    if (!activePrepared || actionInFlightRef.current) return
    actionInFlightRef.current = true
    setBusy(true)
    setFailed(false)
    try {
      const persisted = await getDb().threadHandoffTickets.get([
        activePrepared.ticket.ticketId,
        "target",
      ])
      if (persisted?.state === "accepted" || persisted?.state === "committed") {
        setPrepared(null)
        return
      }
      const outcome = await declineInboundThreadHandoff(activePrepared.ticket)
      setPrepared(null)
      if (outcome === "recorded") toast.info(t("declinedLater"))
    } catch {
      setFailed(true)
    } finally {
      actionInFlightRef.current = false
      setBusy(false)
    }
  }

  return (
    <ThreadHandoffInboundPrompt
      prepared={activePrepared}
      recovery={activeRecovery}
      busy={busy}
      failed={failed}
      onAccept={() => void accept()}
      onDecline={activePrepared ? () => void handleDecline() : undefined}
    />
  )
}
