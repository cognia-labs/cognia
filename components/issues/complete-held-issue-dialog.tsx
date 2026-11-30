"use client"

/**
 * Asks a person why they complete issues that are held for acceptance
 * (ADR-0264 §2).
 *
 * A held issue is completed by an acceptance receipt or by a person. A person
 * is never refused; the move is recorded as an override, and this dialog is
 * where the board, the inspector and the context menu collect the reason that
 * goes on the record. The reason is optional: the dialog asks, it does not
 * gate. One component serves a single issue and a selection so the two paths
 * describe the same act the same way.
 */

import { useTranslations } from "next-intl"
import { useState } from "react"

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
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { COMPLETION_OVERRIDE_REASON_MAX } from "@/lib/issues/state-machine"
import type { UnifiedIssueItem } from "@/types/issues/unified"

export interface CompleteHeldIssueDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The held issues this completion would override. */
  items: readonly UnifiedIssueItem[]
  /**
   * Called with the trimmed reason, or undefined when the person gave none.
   * It reports its own failures (a toast); the dialog only waits for it.
   */
  onConfirm: (reason: string | undefined) => Promise<void> | void
}

export function CompleteHeldIssueDialog({
  open,
  onOpenChange,
  items,
  onConfirm,
}: CompleteHeldIssueDialogProps) {
  const t = useTranslations("issues")
  const [reason, setReason] = useState("")
  const [busy, setBusy] = useState(false)

  // Each opening starts blank: a reason belongs to one decision. Adjusted
  // while rendering, when `open` changes, rather than in an effect.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setReason("")
  }

  const single = items.length === 1 ? items[0] : null

  async function confirm() {
    setBusy(true)
    try {
      const trimmed = reason.trim()
      await onConfirm(trimmed ? trimmed : undefined)
      onOpenChange(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent data-testid="issue-complete-held-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {single
              ? t("completeHeld.titleOne", { identifier: single.identifier })
              : t("completeHeld.titleMany", { count: items.length })}
          </AlertDialogTitle>
          <AlertDialogDescription>{t("completeHeld.body")}</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="grid gap-2">
          <Label htmlFor="issue-complete-held-reason">{t("completeHeld.reasonLabel")}</Label>
          <Textarea
            id="issue-complete-held-reason"
            value={reason}
            maxLength={COMPLETION_OVERRIDE_REASON_MAX}
            placeholder={t("completeHeld.reasonPlaceholder")}
            onChange={(event) => setReason(event.target.value)}
            data-testid="issue-complete-held-reason"
          />
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel data-testid="issue-complete-held-cancel">
            {t("completeHeld.cancel")}
          </AlertDialogCancel>
          <AlertDialogAction
            disabled={busy || items.length === 0}
            onClick={(event) => {
              // Keep the dialog up until the write lands, so a slow move cannot
              // look like it silently did nothing.
              event.preventDefault()
              void confirm()
            }}
            data-testid="issue-complete-held-confirm"
          >
            {busy ? t("completeHeld.working") : t("completeHeld.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
