"use client"

/**
 * The approver's half of a host escalation (ADR-0153).
 *
 * A paired device asking for an admin lease is refused until a human answers
 * here. Mounted on every shell rather than behind `DesktopOnlyInitializers`,
 * because on a headless deployment the host has no screen at all and another
 * paired device IS the only interactive approver there is.
 *
 * ## The frame is a nudge; the list is the truth
 *
 * `host-consent://requested` reaches every subscriber, including the device
 * that asked. What a given device may actually answer is decided by the host
 * — `host_consent_pending` filters out the caller's own asks, and refuses
 * outright for a device without `host.admin`. So every frame triggers a
 * re-read and nothing is rendered from the payload. That also makes the read
 * the capability probe: a refusal renders nothing, which is the correct UI for
 * "you are not the approver".
 *
 * ## Why the operations are shown verbatim
 *
 * The rows list raw command names. Prose would have to summarise what a lease
 * covers, and a summary that drifts from the operation list is worse than an
 * opaque one — the person reading this is deciding whether to hand a device
 * host-admin authority for ten minutes, and the command names are the exact
 * scope of what they are granting. An ask for one change grants only that
 * change, so the change is shown instead (`HostConsentChange`).
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { ShieldAlertIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionCallout,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import { useProjectEnvironments } from "@/hooks/workspace/use-project-environments"
import { cn } from "@/lib/utils"
import {
  listPendingHostConsent,
  respondToHostConsent,
  subscribeToHostConsent,
  type HostConsentRequest,
} from "@/lib/host-consent/client"
import { getPairedDevice } from "@/lib/db/paired-devices"

import { comparedWorkspace, HostConsentChange } from "./host-consent-change"

export function HostConsentPrompt() {
  const t = useTranslations("hostConsent")
  const [requests, setRequests] = useState<HostConsentRequest[]>([])
  const [label, setLabel] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const refresh = useCallback(async () => {
    let open: HostConsentRequest[]
    try {
      open = await listPendingHostConsent()
    } catch {
      // Not an approver, no host, or offline. All three mean the same thing to
      // this surface, and none of them is an error worth showing: the operator
      // did not ask for anything.
      setRequests([])
      return
    }
    setRequests(open)

    const next = open[0]
    if (!next) {
      setLabel(null)
      return
    }
    // Best effort. The paired-devices table lives on whichever shell did the
    // pairing, so an approver phone usually has no row for the asking device
    // and falls back to the id — which is still exact, just unfriendly.
    try {
      setLabel((await getPairedDevice(next.deviceId))?.label ?? null)
    } catch {
      setLabel(null)
    }
  }, [])

  useEffect(() => {
    // A read of the host, not a derivation of props — there is nothing to
    // compute this from, and the state lands a microtask later when the RPC
    // answers. The rule cannot express fetch-on-mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh()
    return subscribeToHostConsent(() => {
      void refresh()
    })
  }, [refresh])

  const current = requests[0]
  const compared = current?.change && comparedWorkspace(current.operations[0]!, current.change)
  const stored = useProjectEnvironments(compared)
  // Nobody approves a change that is not on the screen yet.
  const unread = compared !== undefined && stored.status === "loading"

  const answer = useCallback(
    async (approve: boolean) => {
      if (!current) return
      setBusy(true)
      setFailed(false)
      try {
        await respondToHostConsent(current.id, approve)
      } catch {
        setFailed(true)
      } finally {
        setBusy(false)
        await refresh()
      }
    },
    [current, refresh]
  )

  if (!current) return null
  const { change } = current

  return (
    <Dialog open onOpenChange={() => undefined}>
      <DialogContent
        showCloseButton={false}
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
      >
        <DecisionDialogHeader
          tone="warning"
          icon={<ShieldAlertIcon />}
          badge={
            requests.length > 1 ? (
              <DecisionPill tone="warning">
                {t("more", { count: requests.length - 1 })}
              </DecisionPill>
            ) : null
          }
        >
          <DialogTitle className="text-[15px] leading-snug font-semibold">
            {t(change ? "change.title" : "title")}
          </DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {t(change ? "change.description" : "description", {
              device: label ?? current.deviceId,
            })}
          </DialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          {change ? (
            <HostConsentChange operation={current.operations[0]!} change={change} stored={stored} />
          ) : (
            <DecisionSurfaceBox label={t("operationsLabel")}>
              <ul className="flex flex-wrap gap-1.5 p-3">
                {current.operations.map((operation) => (
                  <li key={operation}>
                    <DecisionPill mono className="bg-popover text-foreground">
                      {operation}
                    </DecisionPill>
                  </li>
                ))}
              </ul>
            </DecisionSurfaceBox>
          )}

          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              <DecisionKeyValueRow
                label={t("codeLabel")}
                value={<span className="font-semibold tracking-[0.12em]">{current.code}</span>}
              />
            </DecisionKeyValueList>
          </DecisionSurfaceBox>

          {failed && (
            <DecisionCallout tone="danger" role="alert">
              {t("failed")}
            </DecisionCallout>
          )}
        </DecisionDialogBody>

        <DecisionDialogFooter>
          <Button
            variant="outline"
            className="text-destructive hover:text-destructive"
            onClick={() => void answer(false)}
            disabled={busy}
          >
            {t("deny")}
          </Button>
          <Button onClick={() => void answer(true)} disabled={busy || unread}>
            {t("approve")}
          </Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
