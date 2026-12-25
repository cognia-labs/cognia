"use client"

// Uninstall (delete) confirmation. Mirrors components/skills/skill-delete-
// dialog.tsx but adds an opt-in "cascade" toggle that also drops the plugin's
// stored data, permissions and analytics (`uninstallPluginForHost` with
// `cascade`). The runtime teardown, file removal and scheduled-job cleanup
// always run.
//
// Exactly ONE outcome per dialog. Radix's Action and Cancel both close the
// dialog through `onOpenChange(false)`, so wiring `onCancel` to both the
// Cancel click and `onOpenChange` — and letting Action close the dialog on top
// of `onConfirm` — advanced a batch-uninstall queue twice per answer and
// silently skipped every other selected plugin. Now:
//   - Action prevents the default close, runs `onConfirm`, and the host
//     advances once after the uninstall settles;
//   - Cancel, Escape and the overlay all reach `onCancel` through
//     `onOpenChange(false)` only.
// While an uninstall is in flight the dialog cannot be dismissed, so a second
// answer cannot race the first.

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionCallout,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
} from "@/components/shared/decision-dialog-shell"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"

interface Props {
  open: boolean
  pluginName: string
  providesAuth?: boolean
  requiredDependents?: string[]
  serviceConsumers?: string[]
  libraryExportCount?: number
  onCancel: () => void
  onConfirm: (options: { cascade: boolean }) => void | Promise<void>
}

export function PluginDeleteDialog({
  open,
  pluginName,
  providesAuth = false,
  requiredDependents = [],
  serviceConsumers = [],
  libraryExportCount = 0,
  onCancel,
  onConfirm,
}: Props) {
  const t = useTranslations("plugins.delete")
  const [cascade, setCascade] = useState(false)
  const [pending, setPending] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  if (wasOpen !== open) {
    setWasOpen(open)
    if (!open) setCascade(false)
  }

  const confirm = async () => {
    setPending(true)
    try {
      await onConfirm({ cascade })
      setCascade(false)
    } finally {
      setPending(false)
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (next || pending) return
        setCascade(false)
        onCancel()
      }}
    >
      <AlertDialogContent className={DECISION_DIALOG_CONTENT_CLASS}>
        <DecisionDialogHeader tone="danger" icon={<Trash2Icon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("title")}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t(isMirroredPluginClient() ? "bodyOnHost" : "body", { name: pluginName })}{" "}
            {t(providesAuth ? "providerAccess" : "consumerAccess")}
          </AlertDialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          {(requiredDependents.length > 0 ||
            serviceConsumers.length > 0 ||
            libraryExportCount > 0) && (
            <DecisionCallout
              tone={requiredDependents.length > 0 ? "danger" : "warning"}
              data-testid="plugin-delete-impact-warning"
            >
              <div className="space-y-1" role="note">
                {requiredDependents.length > 0 && (
                  <p className="font-medium text-destructive">
                    {t("requiredDependentsWarning", { dependents: requiredDependents.join(", ") })}
                  </p>
                )}
                {serviceConsumers.length > 0 && (
                  <p className="text-warning-ink">
                    {t("serviceConsumersWarning", { consumers: serviceConsumers.join(", ") })}
                  </p>
                )}
                {libraryExportCount > 0 && (
                  <p className="text-muted-foreground">
                    {t("libraryExportsWarning", { count: libraryExportCount })}
                  </p>
                )}
              </div>
            </DecisionCallout>
          )}

          <div className="flex items-start gap-2.5 rounded-lg bg-muted/70 p-3">
            <Checkbox
              id="plugin-delete-cascade"
              checked={cascade}
              disabled={pending}
              onCheckedChange={(v) => setCascade(v === true)}
              className="mt-0.5"
            />
            <Label
              htmlFor="plugin-delete-cascade"
              className="cursor-pointer flex-col items-start gap-0.5"
            >
              <div className="text-sm font-medium">{t("cascadeLabel")}</div>
              <p className="text-xs font-normal text-muted-foreground">{t("cascadeHint")}</p>
            </Label>
          </div>
        </DecisionDialogBody>

        <DecisionDialogFooter>
          <AlertDialogCancel disabled={pending}>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            aria-busy={pending || undefined}
            onClick={(event) => {
              // Keep the dialog open until the uninstall settles; the host
              // closes it (or advances the queue) exactly once afterwards.
              event.preventDefault()
              void confirm()
            }}
          >
            {pending ? <Spinner className="size-3.5" /> : null}
            {pending ? t("confirming") : t("confirm")}
          </AlertDialogAction>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
