"use client"

import { useTranslations } from "next-intl"
import { ShieldAlertIcon } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { usePairedHostName } from "@/hooks/companion/use-paired-host-name"
import type { HostApproval } from "@/hooks/plugins/use-host-approval"

/** Says that a person at the Host has to approve this device first. */
export function HostApprovalNotice({
  approval,
  host: named,
}: {
  approval: Pick<HostApproval, "waiting" | "busy">
  /** Absent: the Host this device is paired with or drives. */
  host?: string
}) {
  const t = useTranslations("devices.alwaysOn.consent")
  const tHost = useTranslations("devices.executionHost")
  const paired = usePairedHostName()
  const host = named ?? paired ?? tHost("pairedHost")
  const { waiting, busy } = approval
  if (!waiting) return null
  return (
    <Alert data-testid="host-approval-notice">
      <ShieldAlertIcon className="size-4" />
      <AlertTitle>{t("title", { host })}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>{t(waiting.code ? "body" : "bodyNoCode", { host })}</p>
        {waiting.code ? (
          <code className="block w-fit rounded bg-muted px-2 py-1 font-mono text-base tracking-widest">
            {waiting.code}
          </code>
        ) : null}
        <Button size="sm" disabled={busy} onClick={waiting.again}>
          {t("continue")}
        </Button>
      </AlertDescription>
    </Alert>
  )
}
