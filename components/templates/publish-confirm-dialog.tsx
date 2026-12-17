"use client"

/**
 * The version choice that `service.publish` was already asking for.
 *
 * `publish` refuses a `confirmedBump` that does not match its own conservative
 * suggestion, and returns the reasons behind it, precisely so a human sees why
 * a change is major before it becomes major. The Studio fetched the suggestion
 * and handed it straight back as the confirmation, which satisfied the check
 * and defeated the point: no version was ever shown, and no reason was ever
 * read.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { UploadCloudIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import type { TemplateVersionBump } from "@/lib/templates/contracts"

export interface PublishSuggestion {
  bump: TemplateVersionBump
  reasons: string[]
  /** Version the release will carry if the suggested bump is accepted. */
  nextVersion: string
  currentVersion: string | null
}

export interface PublishConfirmDialogProps {
  suggestion: PublishSuggestion | null
  onOpenChange: (open: boolean) => void
  onConfirm: (bump: TemplateVersionBump) => void
  busy?: boolean
}

export function PublishConfirmDialog({
  suggestion,
  onOpenChange,
  onConfirm,
  busy = false,
}: PublishConfirmDialogProps) {
  const t = useTranslations("templateStudio.publishDialog")
  const open = suggestion !== null
  // Retain the last shown suggestion while Radix animates out so copy never
  // flashes empty interpolation placeholders during exit.
  const [lastSuggestion, setLastSuggestion] = useState<PublishSuggestion | null>(suggestion)
  if (suggestion !== null && suggestion !== lastSuggestion) {
    setLastSuggestion(suggestion)
  }
  const shown = suggestion ?? lastSuggestion
  const isMajor = shown?.bump === "major"

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return
        onOpenChange(next)
      }}
    >
      <DialogContent
        showCloseButton={!busy}
        className={DECISION_DIALOG_CONTENT_CLASS}
        data-testid="template-publish-dialog"
      >
        <DecisionDialogHeader
          tone={isMajor ? "warning" : "info"}
          icon={<UploadCloudIcon />}
          badge={
            shown ? (
              <DecisionPill tone={isMajor ? "warning" : "info"} mono>
                v{shown.nextVersion}
              </DecisionPill>
            ) : null
          }
        >
          <DialogTitle className="text-[15px] leading-snug font-semibold">{t("title")}</DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {shown
              ? t("description", {
                  current: shown.currentVersion ?? t("unreleased"),
                  next: shown.nextVersion,
                })
              : ""}
          </DialogDescription>
        </DecisionDialogHeader>
        {shown ? (
          <DecisionDialogBody>
            <DecisionSurfaceBox label={t(`bump.${shown.bump}`)}>
              {shown.reasons.length > 0 ? (
                <ul
                  className="list-disc space-y-1 px-7 py-2.5 text-xs"
                  data-testid="template-publish-reasons"
                >
                  {shown.reasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              ) : (
                <p className="px-3 py-2.5 text-xs text-muted-foreground">{t("noReasons")}</p>
              )}
            </DecisionSurfaceBox>
          </DecisionDialogBody>
        ) : null}
        <DecisionDialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            {t("cancel")}
          </Button>
          <Button
            onClick={() => suggestion && onConfirm(suggestion.bump)}
            disabled={busy || !suggestion}
            data-testid="template-publish-confirm"
          >
            {t("confirm", { version: shown?.nextVersion ?? "" })}
          </Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
