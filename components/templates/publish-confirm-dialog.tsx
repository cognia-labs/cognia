"use client"

/**
 * The version choice that `service.publish` asks for (ADR-0284).
 *
 * The service works out the smallest step a change needs and why. The author
 * reads that here and may pick a larger one. Every place that publishes a
 * template goes through this dialog, so nobody releases a version unseen.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { UploadCloudIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionPill,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import type { TemplateVersionBump } from "@/lib/templates/contracts"
import type { TemplateService } from "@/lib/templates/service"

export type PublishSuggestion = Awaited<ReturnType<TemplateService["getPublishSuggestion"]>>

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
  const [chosen, setChosen] = useState<TemplateVersionBump | null>(null)
  if (suggestion !== null && suggestion !== lastSuggestion) {
    setLastSuggestion(suggestion)
    setChosen(null)
  }
  const shown = suggestion ?? lastSuggestion
  const release = shown?.choices.find(({ bump }) => bump === chosen) ?? shown?.choices[0]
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
          // Clear of the close button.
          className="pr-12"
          tone={isMajor ? "warning" : "info"}
          icon={<UploadCloudIcon />}
          badge={
            release ? (
              <DecisionPill tone={isMajor ? "warning" : "info"} mono>
                v{release.version}
              </DecisionPill>
            ) : null
          }
        >
          <DialogTitle className="text-[15px] leading-snug font-semibold">{t("title")}</DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {shown && release
              ? t("description", {
                  current: shown.currentVersion ?? t("unreleased"),
                  next: release.version,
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
                  {shown.reasons.map(({ code, id = "" }) => (
                    <li key={`${code}:${id}`}>{t(`reason.${code}`, { id })}</li>
                  ))}
                </ul>
              ) : (
                <p className="px-3 py-2.5 text-xs text-muted-foreground">{t("noReasons")}</p>
              )}
            </DecisionSurfaceBox>
            {shown.choices.length > 1 ? (
              <DecisionSurfaceBox label={t("version")}>
                <RadioGroup
                  aria-label={t("version")}
                  value={release?.bump}
                  onValueChange={(value) => setChosen(value as TemplateVersionBump)}
                  disabled={busy}
                  className="gap-0 py-1"
                >
                  {shown.choices.map(({ bump, version }, index) => (
                    <Label
                      key={bump}
                      htmlFor={`template-publish-${bump}`}
                      className="flex items-center gap-2 px-3 py-1.5 text-xs font-normal"
                    >
                      <RadioGroupItem
                        value={bump}
                        id={`template-publish-${bump}`}
                        data-testid={`template-publish-${bump}`}
                      />
                      <span className="font-medium">{t(`choice.${bump}`)}</span>
                      {index === 0 ? (
                        <span className="text-muted-foreground">{t("smallest")}</span>
                      ) : null}
                      <span className="ml-auto font-mono">v{version}</span>
                    </Label>
                  ))}
                </RadioGroup>
              </DecisionSurfaceBox>
            ) : null}
          </DecisionDialogBody>
        ) : null}
        <DecisionDialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            {t("cancel")}
          </Button>
          <Button
            onClick={() => release && onConfirm(release.bump)}
            disabled={busy || !suggestion}
            data-testid="template-publish-confirm"
          >
            {t("confirm", { version: release?.version ?? "" })}
          </Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
