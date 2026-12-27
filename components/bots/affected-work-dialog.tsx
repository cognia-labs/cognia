"use client"

/**
 * Asks before a settings change drops accepted work, and says how much.
 *
 * The write itself refused the change and counted the work in its own
 * transaction, so the numbers are what would be lost, not a guess made before
 * the click. Nothing has changed while this is open.
 */

import { useTranslations } from "next-intl"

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
import type { AffectingBotChange } from "@/hooks/bots/use-bot-lifecycle-actions"

const KINDS = ["running", "waiting", "queued"] as const

export interface AffectedWorkDialogProps {
  change: AffectingBotChange | null
  busy: boolean
}

export function AffectedWorkDialog({ change, busy }: AffectedWorkDialogProps) {
  const t = useTranslations("bots")
  if (!change) return null

  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && change.dismiss()}>
      <AlertDialogContent data-testid="bot-affected-work-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("affectedWork.title")}</AlertDialogTitle>
          <AlertDialogDescription>{t("affectedWork.body")}</AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          {KINDS.filter((kind) => change.work[kind] > 0).map((kind) => (
            <li key={kind}>{t(`affectedWork.${kind}`, { count: change.work[kind] })}</li>
          ))}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{t("affectedWork.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(event) => {
              // Radix closes on click by default. The dialog has to outlive the
              // write so a refusal can keep it open with the toast beside it.
              event.preventDefault()
              void change.confirm()
            }}
            data-testid="bot-affected-work-confirm"
          >
            {t("affectedWork.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
