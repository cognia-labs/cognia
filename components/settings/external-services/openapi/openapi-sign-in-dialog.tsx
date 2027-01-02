"use client"

import { useEffect, useId, useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useOpenApiError } from "@/hooks/external-services/use-openapi-error"
import {
  requiredOpenApiSchemes,
  type OpenApiCredentialChanges,
} from "@/lib/external-services/openapi/credentials"
import {
  changeOpenApiCredentials,
  listOpenApiSignIns,
  type OpenApiService,
} from "@/lib/external-services/openapi/services"
import { OpenApiSignInFields } from "./openapi-sign-in-fields"

/** Enter, replace or remove the secrets of an imported API. */
export function OpenApiSignInDialog({
  service,
  onClose,
}: {
  service: OpenApiService
  onClose: () => void
}) {
  const t = useTranslations("settings.externalServices.openapi")
  const tActions = useTranslations("settings.externalServices.actions")
  const describe = useOpenApiError()
  const id = useId()
  const importId = service.row.id
  const [stored, setStored] = useState<Record<string, { username?: string }>>()
  const [changes, setChanges] = useState<OpenApiCredentialChanges>({})
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>(null)

  useEffect(() => {
    let current = true
    listOpenApiSignIns(importId).then(
      (found) => current && setStored(found),
      (cause: unknown) => current && setError(cause)
    )
    return () => {
      current = false
    }
  }, [importId])

  const save = async (next: OpenApiCredentialChanges) => {
    setSaving(true)
    setError(null)
    try {
      await changeOpenApiCredentials(service, next)
      toast.success(t("signIn.saved", { name: service.row.label }))
      onClose()
    } catch (cause) {
      setError(cause)
      setSaving(false)
    }
  }
  const storedIds = Object.keys(stored ?? {})

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("signIn.dialogTitle", { name: service.row.label })}</DialogTitle>
          <DialogDescription>{t("signIn.description")}</DialogDescription>
        </DialogHeader>
        <form
          id={id}
          className="space-y-4"
          onSubmit={(event: FormEvent) => {
            event.preventDefault()
            void save(changes)
          }}
        >
          <OpenApiSignInFields
            schemes={requiredOpenApiSchemes(service.provider)}
            stored={stored ?? {}}
            value={changes}
            onChange={setChanges}
            disabled={saving || !stored}
          />
          {error !== null && (
            <p role="alert" className="text-sm text-destructive">
              {describe(error)}
            </p>
          )}
        </form>
        <DialogFooter>
          {storedIds.length > 0 && (
            <Button
              variant="destructive"
              className="sm:mr-auto"
              disabled={saving}
              onClick={() => void save(Object.fromEntries(storedIds.map((key) => [key, null])))}
            >
              {t("signIn.remove")}
            </Button>
          )}
          <Button variant="outline" disabled={saving} onClick={onClose}>
            {tActions("cancel")}
          </Button>
          <Button type="submit" form={id} disabled={saving || Object.keys(changes).length === 0}>
            {t(saving ? "signIn.saving" : "signIn.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
