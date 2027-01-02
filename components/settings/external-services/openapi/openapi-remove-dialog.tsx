"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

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
import { useOpenApiError } from "@/hooks/external-services/use-openapi-error"
import {
  removeOpenApiService,
  type BrokenOpenApiService,
  type OpenApiService,
} from "@/lib/external-services/openapi/services"

/** Remove an imported API with its sign-in and what was allowed for it. */
export function OpenApiRemoveDialog({
  service,
  onClose,
}: {
  service: OpenApiService | BrokenOpenApiService
  onClose: () => void
}) {
  const t = useTranslations("settings.externalServices")
  const describe = useOpenApiError()
  const name = service.row.label
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const remove = async () => {
    setRemoving(true)
    setError(null)
    try {
      await removeOpenApiService(service.row.id)
      toast.success(t("openapi.remove.done", { name }))
      onClose()
    } catch (cause) {
      setError(cause)
      setRemoving(false)
    }
  }

  return (
    <AlertDialog open onOpenChange={(open) => !open && !removing && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("openapi.remove.title", { name })}</AlertDialogTitle>
          <AlertDialogDescription>
            {t(
              service.row.sourceKind === "plugin"
                ? "openapi.remove.descriptionPlugin"
                : "openapi.remove.description"
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error !== null && (
          <p role="alert" className="text-sm text-destructive">
            {describe(error)}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={removing}>{t("actions.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            disabled={removing}
            onClick={(event) => {
              // The dialog stays until the secret store has answered.
              event.preventDefault()
              void remove()
            }}
          >
            {t("openapi.remove.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
