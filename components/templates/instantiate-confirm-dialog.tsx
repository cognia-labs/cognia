"use client"

/**
 * The confirmation `plan.requiresConfirmation` was already asking for.
 *
 * A preflight plan reports `needs-confirmation` whenever one of its bindings
 * resolves a secret reference or a twin slot, and the preflight alert already
 * says so. The instantiate button passed `confirmed: true` unconditionally, so
 * the one gate the plan asks for was answered by the caller on the user's
 * behalf and the sensitive bindings were never named.
 */

import { useTranslations } from "next-intl"
import { ShieldAlertIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
  DecisionSurfaceBox,
} from "@/components/shared/decision-dialog-shell"
import type { TemplatePreflightPlan } from "@/lib/templates/service"

export interface InstantiateConfirmDialogProps {
  plan: TemplatePreflightPlan | undefined
  onOpenChange: (open: boolean) => void
  onConfirm: (plan: TemplatePreflightPlan) => void
  busy?: boolean
}

export function InstantiateConfirmDialog({
  plan,
  onOpenChange,
  onConfirm,
  busy = false,
}: InstantiateConfirmDialogProps) {
  const t = useTranslations("templateStudio.instantiateDialog")
  const sensitive = plan?.bindings.filter((binding) => binding.sensitive) ?? []

  return (
    <Dialog
      open={plan !== undefined}
      onOpenChange={(next) => {
        if (!next && busy) return
        onOpenChange(next)
      }}
    >
      <DialogContent
        showCloseButton={!busy}
        className={DECISION_DIALOG_CONTENT_CLASS}
        data-testid="template-instantiate-dialog"
      >
        <DecisionDialogHeader tone="warning" icon={<ShieldAlertIcon />}>
          <DialogTitle className="text-[15px] leading-snug font-semibold">{t("title")}</DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {t("description")}
          </DialogDescription>
        </DecisionDialogHeader>
        <DecisionDialogBody>
          <DecisionSurfaceBox label={t("sensitiveTitle", { count: sensitive.length })}>
            <ul
              className="list-disc space-y-1 px-7 py-2.5 text-xs"
              data-testid="template-instantiate-bindings"
            >
              {sensitive.map((binding) => (
                <li key={binding.slotId}>
                  <span className="font-mono text-xs">{binding.slotId}</span>{" "}
                  {t(`kind.${binding.kind}`)}
                </li>
              ))}
            </ul>
          </DecisionSurfaceBox>
        </DecisionDialogBody>
        <DecisionDialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            {t("cancel")}
          </Button>
          <Button
            onClick={() => plan && onConfirm(plan)}
            disabled={busy || !plan}
            data-testid="template-instantiate-confirm"
          >
            {t("confirm")}
          </Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
