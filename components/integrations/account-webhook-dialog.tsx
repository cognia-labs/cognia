"use client"

import { useId, useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useReturnFocus } from "@/hooks/ui/use-return-focus"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { changeIngressWebhook } from "@/lib/integrations/ingress-webhook"
import { normalizePublicBaseUrl } from "@/lib/integrations/webhook-url"

export interface IntegrationAccountWebhookDialogProps {
  account: IntegrationAccountRow
  onClose: () => void
  /** What the change did, in words, for the row that stays. */
  onChanged: (message: string) => void
}

/** Changes the secret or the public address an account receives at. Mount it to open it. */
export function IntegrationAccountWebhookDialog({
  account,
  onClose,
  onChanged,
}: IntegrationAccountWebhookDialogProps) {
  const t = useTranslations("integrations")
  const id = useId()
  useReturnFocus()
  const [secret, setSecret] = useState("")
  const [publicBaseUrl, setPublicBaseUrl] = useState("")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()

  async function save(event: FormEvent) {
    event.preventDefault()
    const typed = publicBaseUrl.trim()
    const base = typed ? normalizePublicBaseUrl(typed) : undefined
    if (typed && !base) {
      setError(t("errors.publicUrlInvalid"))
      return
    }
    setSaving(true)
    setError(undefined)
    try {
      const { remote, url, failedRepositories } = await changeIngressWebhook({
        pluginId: account.pluginId,
        accountId: account.id,
        secret: secret || undefined,
        publicBaseUrl: base,
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
      onChanged(
        failedRepositories.length > 0
          ? t("accounts.webhook.failedRepositories", {
              repositories: failedRepositories.join(", "),
            })
          : remote === "updated"
            ? t("accounts.webhook.updated")
            : url
              ? t("accounts.webhook.manualAt", { url })
              : t("accounts.webhook.manual")
      )
      onClose()
    } catch {
      setError(t("accounts.webhook.failed"))
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent>
        <form className="grid gap-4" onSubmit={(event) => void save(event)}>
          <DialogHeader>
            <DialogTitle>{t("accounts.webhook.title", { account: account.label })}</DialogTitle>
            <DialogDescription>{t("accounts.webhook.description")}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-secret`}>{t("accounts.webhook.secret")}</Label>
            <Input
              id={`${id}-secret`}
              type="password"
              autoComplete="new-password"
              aria-describedby={`${id}-secret-hint`}
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
            />
            <p id={`${id}-secret-hint`} className="text-xs text-muted-foreground">
              {t("accounts.webhook.secretHint")}
            </p>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-url`}>{t("subscriptions.publicBaseUrl")}</Label>
            <Input
              id={`${id}-url`}
              aria-describedby={`${id}-url-hint`}
              placeholder={
                account.ingressEndpoint?.publicBaseUrl ??
                t("subscriptions.publicBaseUrlPlaceholder")
              }
              value={publicBaseUrl}
              onChange={(event) => setPublicBaseUrl(event.target.value)}
            />
            <p id={`${id}-url-hint`} className="text-xs text-muted-foreground">
              {t("accounts.webhook.publicBaseUrlHint")}
            </p>
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
              {t("accounts.webhook.cancel")}
            </Button>
            <Button type="submit" disabled={saving || (!secret && !publicBaseUrl.trim())}>
              {t("accounts.webhook.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
