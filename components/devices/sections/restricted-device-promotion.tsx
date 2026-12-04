"use client"

/**
 * The class change of a restricted device (ADR-0245 §1, A04).
 *
 * A device paired with a restricted invitation holds no Host-level grant and
 * the Host refuses it one on every other path, so the grant switches above
 * stay off for it. Making it a Host device is this one deliberate step: a
 * confirmation that spells out what it then holds (what an Owner invitation
 * would have given it), then the biometric guard and the Host's audited
 * `companion_device_promote`, which `actions.promote` runs.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ShieldCheckIcon } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import type { DeviceGrantActions } from "@/hooks/devices/use-device-grant-actions"

export interface RestrictedDevicePromotionProps {
  deviceId: string
  label: string
  /** Revoked or otherwise not changeable here. */
  disabled?: boolean
  promote: DeviceGrantActions["promote"]
}

const CONSEQUENCES = [
  "consequenceAgents",
  "consequenceShell",
  "consequenceAdmin",
  "consequenceGrants",
] as const

export function RestrictedDevicePromotion({
  deviceId,
  label,
  disabled = false,
  promote,
}: RestrictedDevicePromotionProps) {
  const t = useTranslations("devices.access.promotion")
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)

  return (
    <Alert data-testid="device-access-restricted">
      <ShieldCheckIcon className="size-4" aria-hidden="true" />
      <AlertTitle>{t("title")}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>{t("body")}</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || busy}
          onClick={() => setConfirming(true)}
          data-testid={`device-promote-${deviceId}`}
        >
          {t("action")}
        </Button>
      </AlertDescription>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirmTitle", { label })}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                <p>{t("confirmIntro")}</p>
                <ul className="list-disc space-y-1 pl-5" data-testid="device-promote-consequences">
                  {CONSEQUENCES.map((key) => (
                    <li key={key}>{t(key)}</li>
                  ))}
                </ul>
                <p>{t("confirmAudit")}</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirming(false)
                setBusy(true)
                void promote(deviceId, label).finally(() => setBusy(false))
              }}
              data-testid={`device-promote-confirm-${deviceId}`}
            >
              {t("confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Alert>
  )
}
