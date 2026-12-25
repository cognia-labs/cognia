"use client"

/**
 * An action of a plugin on a found thing (ADR-0279). The Host builds the
 * question from its own last read and gives it a one-time token. Reading runs
 * at once, anything else asks every time.
 */

import { useLocale, useTranslations } from "next-intl"
import { useEffect, useRef, useState } from "react"
import { AlertTriangleIcon, ShieldAlertIcon } from "lucide-react"
import { toast } from "sonner"

import { HostApprovalNotice } from "@/components/plugins/endpoints/host-approval-notice"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionKeyValueList,
  DecisionKeyValueRow,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { useHostApproval } from "@/hooks/plugins/use-host-approval"
import type { FoundOrigin } from "@/lib/devices/discovery-view"
import {
  changeDiscovery,
  DiscoveryRequestError,
  readDiscovery,
  type DiscoveryHostRef,
} from "@/lib/plugin/discovery/client"
import type { DiscoveryAction, DiscoveryActionPreview } from "@/lib/plugin/discovery/protocol"

export interface RecordActionDialogProps {
  host: DiscoveryHostRef
  hostName: string
  origin: FoundOrigin
  action: DiscoveryAction
  /** `ran`: the tool may answer something else now. */
  onClose: (ran: boolean) => void
}

export function RecordActionDialog({
  host,
  hostName,
  origin,
  action,
  onClose,
}: RecordActionDialogProps) {
  const t = useTranslations("devices.otherTools.action")
  const locale = useLocale()
  const approval = useHostApproval()
  const [preview, setPreview] = useState<DiscoveryActionPreview | null>(null)

  const onError = (error: unknown) => {
    const code = error instanceof DiscoveryRequestError ? error.code : "failed"
    toast.error(t(code, { action: action.label, host: hostName }))
    onClose(code === "failed" && preview !== null)
  }

  const run = (token: string) =>
    void approval.run(async () => {
      const { message } = await changeDiscovery(host, { op: "action_run", token })
      toast.success(message || t("done", { action: action.label }))
      onClose(true)
    }, onError)

  const asked = useRef(false)
  useEffect(() => {
    if (asked.current) return
    asked.current = true
    readDiscovery(host, {
      op: "action_preview",
      pluginId: origin.source.pluginId,
      endpointId: origin.source.endpointId,
      sourceId: origin.read.sourceId,
      readId: origin.read.readId,
      actionId: action.actionId,
      recordId: origin.record.id,
      locale,
    }).then((answer) => {
      setPreview(answer)
      if (answer.risk === "read") run(answer.token)
    }, onError)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening
  }, [])

  // Reading shows nothing, unless a person at the Host has to approve it.
  if (!preview || (preview.risk === "read" && !approval.waiting)) return null
  const destructive = preview.risk === "destructive"

  return (
    <AlertDialog open onOpenChange={(open) => !open && !approval.busy && onClose(false)}>
      <AlertDialogContent className={DECISION_DIALOG_CONTENT_CLASS} data-testid="record-action">
        <DecisionDialogHeader
          tone={destructive ? "danger" : "warning"}
          icon={destructive ? <AlertTriangleIcon /> : <ShieldAlertIcon />}
        >
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold break-words">
            {t("title", { action: preview.actionLabel })}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed break-words">
            {t("description", { plugin: preview.pluginName, source: preview.sourceLabel })}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogBody>
          <HostApprovalNotice approval={approval} host={hostName} />
          <DecisionSurfaceBox>
            <DecisionKeyValueList>
              <DecisionKeyValueRow label={t("target")} value={preview.recordName} mono={false} />
              {preview.recordPath ? (
                <DecisionKeyValueRow label={t("path")} value={preview.recordPath} />
              ) : null}
              {preview.risk === "read" ? null : (
                <DecisionKeyValueRow
                  label={t("risk")}
                  value={t(destructive ? "riskDestructive" : "riskWrite")}
                  mono={false}
                  tone={destructive ? "danger" : "warning"}
                />
              )}
            </DecisionKeyValueList>
          </DecisionSurfaceBox>
          {origin.source.kind === "program" ? (
            <p className="text-xs text-muted-foreground">{t("claim")}</p>
          ) : null}
        </DecisionDialogBody>
        <DecisionDialogFooter>
          <AlertDialogCancel disabled={approval.busy}>{t("cancel")}</AlertDialogCancel>
          {approval.waiting ? null : (
            <Button
              variant={destructive ? "destructive" : "default"}
              disabled={approval.busy}
              onClick={() => run(preview.token)}
            >
              {t(approval.busy ? "running" : "run")}
            </Button>
          )}
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
