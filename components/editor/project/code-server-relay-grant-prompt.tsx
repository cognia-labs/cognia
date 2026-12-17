"use client"

/**
 * The desktop owner's answer to "let this paired device into this project's
 * Pro IDE".
 *
 * The desktop's workbench runs code-server without a password and with full
 * terminals, because only this machine can reach it. Relaying it to a paired
 * device hands that device the same terminals, so the host asks here, once
 * per device and project; the approval lasts until it is revoked in
 * Settings → Pro IDE. Desktop-only: the answer is the owner's gesture at this
 * machine, and the commands behind it are local by contract.
 *
 * The event is a nudge and the pending list is the truth, as in
 * `HostConsentPrompt`: every frame triggers a re-read.
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { SquareTerminalIcon } from "lucide-react"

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
import { cn } from "@/lib/utils"
import {
  CODESERVER_EVENTS,
  codeServerClient,
  type CodeServerRelayGrantRequest,
} from "@/lib/codeserver/client"
import { getPairedDevice } from "@/lib/db/paired-devices"
import { isTauri } from "@/lib/tauri"
import { onTauriEvent } from "@/lib/tauri/events"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"

const projectName = (root: string) =>
  root
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || root

export function CodeServerRelayGrantPrompt() {
  const t = useTranslations("projectEditor.proIde.relayGrant")
  const [requests, setRequests] = useState<CodeServerRelayGrantRequest[]>([])
  const [label, setLabel] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const refresh = useCallback(async () => {
    let open: CodeServerRelayGrantRequest[]
    try {
      open = await codeServerClient.relayGrantPending()
    } catch {
      setRequests([])
      return
    }
    setRequests(open)
    const next = open[0]
    if (!next) {
      setLabel(null)
      return
    }
    try {
      setLabel((await getPairedDevice(next.deviceId))?.label ?? null)
    } catch {
      setLabel(null)
    }
  }, [])

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let unlisten: (() => void) | null = null
    // Fetch-on-mount: asks raised before this mounted are only in the list.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh()
    void onTauriEvent(CODESERVER_EVENTS.relayGrantRequested, () => {
      if (!cancelled) void refresh()
    }).then((fn) => {
      if (cancelled) fn()
      else unlisten = fn
    })
    return () => {
      cancelled = true
      safeUnlisten(unlisten)
    }
  }, [refresh])

  const current = requests[0]

  const answer = useCallback(
    async (approve: boolean) => {
      if (!current) return
      setBusy(true)
      setFailed(false)
      try {
        await codeServerClient.relayGrantRespond(current.id, approve)
      } catch {
        // Expired or already answered; the re-read below drops it.
        setFailed(true)
      } finally {
        setBusy(false)
        await refresh()
      }
    },
    [current, refresh]
  )

  if (!current) return null

  const device = label ?? current.deviceId
  return (
    <Dialog open onOpenChange={() => undefined}>
      <DialogContent
        showCloseButton={false}
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
        data-testid="code-server-relay-grant-prompt"
      >
        <DecisionDialogHeader
          tone="warning"
          icon={<SquareTerminalIcon />}
          badge={
            requests.length > 1 ? (
              <DecisionPill tone="warning">
                {t("more", { count: requests.length - 1 })}
              </DecisionPill>
            ) : null
          }
        >
          <DialogTitle className="text-[15px] leading-snug font-semibold">{t("title")}</DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {t("description", { device, project: projectName(current.root) })}
          </DialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              <DecisionKeyValueRow label={t("folderLabel")} value={current.root} />
            </DecisionKeyValueList>
          </DecisionSurfaceBox>
          <DecisionCallout tone="warning">
            <div className="space-y-1">
              <p>{t("risk")}</p>
              <p className="opacity-85">{t("lasting")}</p>
            </div>
          </DecisionCallout>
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
          <Button onClick={() => void answer(true)} disabled={busy}>
            {t("approve")}
          </Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
