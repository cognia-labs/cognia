"use client"

import { useState } from "react"
import { KeyRoundIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { ResponsiveFormDialog } from "@/components/shared/responsive-form-dialog"
import { Button } from "@/components/ui/button"
import { useReturnFocus } from "@/hooks/ui/use-return-focus"
import {
  clearStrandedGithubCredentials,
  StrandedCredentialsUncertain,
  type StrandedGithubCredentials,
} from "@/lib/integrations/github-stranded-credentials"

export interface StrandedCredentialsDialogProps {
  stranded: StrandedGithubCredentials
  onClose: () => void
  /** The list has to be read again. */
  onChanged: () => void
}

/**
 * GitHub credentials nothing uses. Clearing them is for a person to decide,
 * and only once every local profile could say that none of them is its own.
 */
export function StrandedCredentialsDialog({
  stranded: { credentials, unopenedProfiles },
  onClose,
  onChanged,
}: StrandedCredentialsDialogProps) {
  const t = useTranslations("integrations.stranded")
  useReturnFocus()
  const [busy, setBusy] = useState(false)
  const [profiles, setProfiles] = useState(unopenedProfiles)
  const uncertain = profiles.length > 0

  async function clear() {
    setBusy(true)
    try {
      const count = await clearStrandedGithubCredentials(credentials.map(({ id }) => id))
      toast.success(t("cleared", { count }))
      onChanged()
      onClose()
    } catch (error) {
      if (error instanceof StrandedCredentialsUncertain) setProfiles(error.profiles)
      else toast.error(t("failed"))
      onChanged()
      setBusy(false)
    }
  }

  return (
    <ResponsiveFormDialog
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={t("title")}
      description={
        uncertain ? t("description") : `${t("description")}${t("sentenceGap")}${t("checked")}`
      }
      footer={
        <>
          <Button autoFocus variant="outline" disabled={busy} onClick={onClose}>
            {t("keep")}
          </Button>
          <Button variant="destructive" disabled={busy || uncertain} onClick={() => void clear()}>
            {t("clear", { count: credentials.length })}
          </Button>
        </>
      }
    >
      <ul className="divide-y">
        {credentials.map(({ id, kind, label, hostUrl }) => (
          <li key={id} className="flex items-start gap-3 py-2.5">
            <KeyRoundIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="min-w-0">
              <p className="text-sm font-medium [overflow-wrap:anywhere]">
                {t(kind)}
                {label && <span className="font-normal text-muted-foreground"> · {label}</span>}
              </p>
              <p className="font-mono text-xs [overflow-wrap:anywhere] text-muted-foreground">
                {hostUrl && `${hostUrl} · `}
                {/* The start of its random name tells two of them apart. */}
                {id.replace(/^\w+:/, "").slice(0, 8)}
              </p>
            </div>
          </li>
        ))}
      </ul>
      <p
        role={uncertain ? "alert" : undefined}
        className="text-[13px] leading-relaxed text-pretty text-muted-foreground"
      >
        {uncertain ? t("unopened", { profiles: profiles.join(", ") }) : t("stillValid")}
      </p>
    </ResponsiveFormDialog>
  )
}
