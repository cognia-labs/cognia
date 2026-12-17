"use client"

import { useTranslations } from "next-intl"
import { PlugIcon } from "lucide-react"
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
import { cn } from "@/lib/utils"

export function ConnectionAddScopesDialog({
  pluginName,
  accountLabel,
  scopes,
  onReconnect,
  onDecline,
  onDismiss,
}: {
  pluginName: string
  accountLabel: string
  scopes: string[]
  onReconnect: () => void
  onDecline: () => void
  onDismiss: () => void
}) {
  const t = useTranslations("plugins.auth.connections")
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss()
      }}
    >
      <DialogContent
        showCloseButton={false}
        className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}
      >
        <DecisionDialogHeader tone="info" icon={<PlugIcon />}>
          <DialogTitle className="text-[15px] leading-snug font-semibold">
            {t("addScopesTitle", { plugin: pluginName })}
          </DialogTitle>
          <DialogDescription className="text-[12.5px] leading-relaxed">
            {t("addScopesDescription", {
              plugin: pluginName,
              scopes: scopes.join(", "),
              account: accountLabel,
            })}
          </DialogDescription>
        </DecisionDialogHeader>

        {scopes.length > 0 && (
          <DecisionDialogBody>
            <DecisionSurfaceBox label={t("scopesLabel")}>
              <div className="flex flex-wrap gap-1.5 p-3">
                {scopes.map((scope) => (
                  <DecisionPill key={scope} mono className="bg-popover text-foreground">
                    {scope}
                  </DecisionPill>
                ))}
              </div>
            </DecisionSurfaceBox>
          </DecisionDialogBody>
        )}

        <DecisionDialogFooter
          leading={
            <Button variant="ghost" size="sm" onClick={onDismiss}>
              {t("dismiss")}
            </Button>
          }
        >
          <Button
            variant="outline"
            className="text-destructive hover:text-destructive"
            onClick={onDecline}
          >
            {t("decline")}
          </Button>
          <Button onClick={onReconnect}>{t("reconnect")}</Button>
        </DecisionDialogFooter>
      </DialogContent>
    </Dialog>
  )
}
