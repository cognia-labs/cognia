"use client"

import { useId, useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { useOpenApiError } from "@/hooks/external-services/use-openapi-error"
import {
  listOpenApiWorkflowChanges,
  setOpenApiWorkflowAccess,
  type OpenApiService,
} from "@/lib/external-services/openapi/services"

/** Choose the changes workflows may make: a run has nobody to ask. */
export function OpenApiWorkflowAccessDialog({
  service,
  allowed,
  onClose,
}: {
  service: OpenApiService
  allowed: readonly string[]
  onClose: () => void
}) {
  const t = useTranslations("settings.externalServices")
  const describe = useOpenApiError()
  const id = useId()
  const [chosen, setChosen] = useState<readonly string[]>(allowed)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const changes = listOpenApiWorkflowChanges(service.provider)

  const save = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true)
    setError(null)
    try {
      await setOpenApiWorkflowAccess(service, chosen)
      onClose()
    } catch (cause) {
      setError(cause)
      setSaving(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t("openapi.workflows.title", { name: service.row.label })}</DialogTitle>
          <DialogDescription>{t("openapi.workflows.description")}</DialogDescription>
        </DialogHeader>
        <form id={id} className="space-y-3" onSubmit={(event) => void save(event)}>
          <ul className="max-h-80 space-y-2 overflow-y-auto overscroll-contain">
            {changes.map(({ operationId, method, path, summary, risk }, index) => (
              <li key={operationId} className="flex items-start gap-2">
                <Checkbox
                  id={`${id}-${index}`}
                  className="mt-0.5"
                  checked={chosen.includes(operationId)}
                  disabled={saving}
                  onCheckedChange={(checked) =>
                    setChosen((current) =>
                      checked === true
                        ? [...current, operationId]
                        : current.filter((entry) => entry !== operationId)
                    )
                  }
                />
                <Label
                  htmlFor={`${id}-${index}`}
                  className="min-w-0 flex-1 flex-col items-start gap-0.5"
                >
                  <span className="break-words">{summary ?? operationId}</span>
                  <span className="break-all font-mono text-xs font-normal text-muted-foreground">
                    {method} {path}
                  </span>
                </Label>
                {risk === "destructive" && (
                  <Badge variant="destructive">{t("openapi.risk.destructive")}</Badge>
                )}
              </li>
            ))}
          </ul>
          {error !== null && (
            <p role="alert" className="text-sm text-destructive">
              {describe(error)}
            </p>
          )}
        </form>
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={onClose}>
            {t("actions.cancel")}
          </Button>
          <Button type="submit" form={id} disabled={saving}>
            {t("openapi.workflows.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
