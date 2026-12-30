"use client"

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { AlertTriangleIcon } from "lucide-react"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
} from "@/components/shared/decision-dialog-shell"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { useReturnFocus } from "@/hooks/ui/use-return-focus"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  readIntegrationAccountRemovalImpact,
  type IntegrationAccountRemovalImpact,
} from "@/lib/integrations/account-removal"
import { deleteIntegrationAccount } from "@/lib/integrations/ingress-client"

export interface IntegrationAccountRemovalDialogProps {
  /** Every stored account behind the one the person sees. */
  accounts: IntegrationAccountRow[]
  onClose: () => void
  /** Absent when the account is paused already. */
  onPause?: () => void
}

/**
 * Asks before an account goes, with what would go with it. Mount it to open
 * it: every opening counts again.
 */
export function IntegrationAccountRemovalDialog({
  accounts,
  onClose,
  onPause,
}: IntegrationAccountRemovalDialogProps) {
  const t = useTranslations("integrations.accounts.removal")
  useReturnFocus()
  const [impact, setImpact] = useState<IntegrationAccountRemovalImpact | "unknown">()
  const [removing, setRemoving] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let current = true
    readIntegrationAccountRemovalImpact(accounts).then(
      (read) => current && setImpact(read),
      () => current && setImpact("unknown")
    )
    return () => {
      current = false
    }
    // What the person is asked about is what was there when they asked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function remove() {
    setRemoving(true)
    setFailed(false)
    try {
      for (const { pluginId, id } of accounts) await deleteIntegrationAccount(pluginId, id)
      onClose()
    } catch {
      setFailed(true)
      setRemoving(false)
    }
  }

  return (
    <AlertDialog open onOpenChange={(open) => !open && !removing && onClose()}>
      <AlertDialogContent className={DECISION_DIALOG_CONTENT_CLASS}>
        <DecisionDialogHeader tone="danger" icon={<AlertTriangleIcon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("title", { account: accounts[0].label })}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("description")}
          </AlertDialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogBody>
          {impact === undefined ? (
            <p role="status" className="text-sm text-muted-foreground">
              {t("counting")}
            </p>
          ) : (
            <ul className="list-disc space-y-1.5 pl-4 text-sm">
              {factsOf(impact, t).map((fact) => (
                <li key={fact}>{fact}</li>
              ))}
            </ul>
          )}
          {failed && (
            <p role="alert" className="text-sm text-destructive">
              {t("failed")}
            </p>
          )}
        </DecisionDialogBody>
        <DecisionDialogFooter>
          <AlertDialogCancel size="sm" disabled={removing}>
            {t("cancel")}
          </AlertDialogCancel>
          {onPause && (
            <Button
              size="sm"
              variant="outline"
              disabled={removing}
              onClick={() => {
                onPause()
                onClose()
              }}
            >
              {t("pauseInstead")}
            </Button>
          )}
          <Button
            size="sm"
            variant="destructive"
            disabled={removing || impact === undefined}
            onClick={() => void remove()}
          >
            {t("confirm")}
          </Button>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function factsOf(
  impact: IntegrationAccountRemovalImpact | "unknown",
  t: ReturnType<typeof useTranslations<"integrations.accounts.removal">>
): string[] {
  if (impact === "unknown") return [`${t("eventsUnknown")} ${t("eventsDeleted")}`]
  const { events, sharedAddress, runningActions, unstartedActions, unknownWrites } = impact
  const counted = events ? t("events", events) : t("eventsUnknown")
  const holdsEvents = !events || events.waiting + events.deadLetters > 0
  const fate = t(sharedAddress ? "eventsShared" : "eventsDeleted")
  return [
    holdsEvents ? `${counted} ${fate}` : counted,
    ...(runningActions ? [t("runningActions", { count: runningActions })] : []),
    ...(unstartedActions ? [t("unstartedActions", { count: unstartedActions })] : []),
    ...(unknownWrites ? [t("unknownWrites", { count: unknownWrites })] : []),
    ...(impact.webhook && !sharedAddress ? [t("webhook")] : []),
  ]
}
