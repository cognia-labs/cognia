"use client"

import { useId, useState } from "react"
import { useTranslations } from "next-intl"

import { ResponsiveFormDialog } from "@/components/shared/responsive-form-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { useReturnFocus } from "@/hooks/ui/use-return-focus"
import type { GithubAccess } from "@/lib/integrations/github-access"

export interface GithubAccessDialogProps {
  plugin: string
  account: string
  /** What the plugin may do now. */
  access: GithubAccess | undefined
  /** The step the person clicked, ticked already. */
  asked: "write" | "full"
  /** Names of the actions each step adds. */
  writes: string[]
  destructive: string[]
  onClose: () => void
  onAllow: (access: GithubAccess) => Promise<void>
}

/** Asks how far writing may go. Mount it to open it. */
export function GithubAccessDialog({
  plugin,
  account,
  access,
  asked,
  writes,
  destructive,
  onClose,
  onAllow,
}: GithubAccessDialogProps) {
  const t = useTranslations("integrations.access")
  const id = useId()
  useReturnFocus()
  const [full, setFull] = useState(asked === "full" || access === "full")
  const [write, setWrite] = useState(true)
  const [busy, setBusy] = useState(false)
  // What cannot be undone includes what can.
  const chosen: GithubAccess = full ? "full" : write ? "write" : "read"

  const steps = [
    {
      key: "write",
      label: t("dialog.write", { count: writes.length }),
      names: writes,
      checked: write || full,
      disabled: full,
      onChange: setWrite,
    },
    {
      key: "destructive",
      label: t("dialog.destructive", { count: destructive.length }),
      names: destructive,
      checked: full,
      disabled: false,
      onChange: setFull,
    },
  ].filter(({ names }) => names.length)

  return (
    <ResponsiveFormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={t("dialog.title", { plugin, account })}
      description={t("dialog.description")}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t("dialog.cancel")}
          </Button>
          <Button
            disabled={busy || chosen === "read"}
            onClick={() => {
              setBusy(true)
              void onAllow(chosen).finally(() => setBusy(false))
            }}
          >
            {t("dialog.confirm")}
          </Button>
        </>
      }
    >
      <div className="divide-y">
        {steps.map(({ key, label, names, checked, disabled, onChange }) => (
          <Label
            key={key}
            htmlFor={`${id}-${key}`}
            className="flex cursor-pointer items-start gap-3 py-3 font-normal"
          >
            <Checkbox
              id={`${id}-${key}`}
              className="mt-0.5"
              checked={checked}
              disabled={disabled || busy}
              aria-describedby={`${id}-${key}-names`}
              onCheckedChange={(next) => onChange(next === true)}
            />
            <span className="grid min-w-0 gap-1">
              <span className="font-medium">{label}</span>
              <span
                id={`${id}-${key}-names`}
                className="text-[13px] leading-relaxed text-pretty text-muted-foreground"
              >
                {names.join(t("separator"))}
              </span>
            </span>
          </Label>
        ))}
      </div>
    </ResponsiveFormDialog>
  )
}
