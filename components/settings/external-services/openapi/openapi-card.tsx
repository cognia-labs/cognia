"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { MoreHorizontalIcon, PlugZapIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useOpenApiError } from "@/hooks/external-services/use-openapi-error"
import type { ImportedOpenApi } from "@/hooks/external-services/use-openapi-services"
import { requiredOpenApiSchemes } from "@/lib/external-services/openapi/credentials"
import {
  listOpenApiWorkflowChanges,
  setOpenApiServicePaused,
} from "@/lib/external-services/openapi/services"
import { canToggleServiceConnection } from "@/lib/external-services/suspension"
import { OpenApiImportDialog } from "./openapi-import-dialog"
import { OpenApiRemoveDialog } from "./openapi-remove-dialog"
import { OpenApiSignInDialog } from "./openapi-sign-in-dialog"
import { OpenApiWorkflowAccessDialog } from "./openapi-workflow-access-dialog"

type OpenDialog = "sign-in" | "workflows" | "update" | "remove"

const RISKS = ["read", "write", "destructive"] as const

/** One imported API: whether it can be used now, what it may do, and the next step. */
export function OpenApiCard({
  api: { service, state, workflowAccess, offer },
}: {
  api: ImportedOpenApi
}) {
  const t = useTranslations("settings.externalServices")
  const describe = useOpenApiError()
  const [dialog, setDialog] = useState<OpenDialog | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const { row, connection } = service
  const name = row.label
  const usable = service.provider ? service : undefined
  const schemes = usable ? requiredOpenApiSchemes(usable.provider) : []
  const changes = usable ? listOpenApiWorkflowChanges(usable.provider) : []
  const operations = Object.values(row.operations).filter(({ disabled }) => !disabled)
  const paused = connection.status === "suspended"

  const toggle = async () => {
    setBusy(true)
    setError(null)
    try {
      await setOpenApiServicePaused(connection.id, !paused)
    } catch (cause) {
      setError(cause)
    } finally {
      setBusy(false)
    }
  }
  const close = () => setDialog(null)

  return (
    <Card data-testid={`openapi-${connection.id}`}>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="flex items-center gap-2 text-sm">
              <PlugZapIcon aria-hidden className="size-4 shrink-0" />
              <span className="truncate">{name}</span>
            </CardTitle>
            <p className="mt-1 break-words text-xs text-muted-foreground">
              {row.approvedOrigins.join(", ")}
            </p>
          </div>
          <Badge variant={state === "connected" ? "default" : "secondary"}>
            {t(`openapi.state.${state}`)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-1 text-xs text-muted-foreground">
          {state !== "connected" && <p>{t(`openapi.hint.${state}`)}</p>}
          <p>
            {t(
              "openapi.card.operations",
              Object.fromEntries(
                RISKS.map((risk) => [
                  risk,
                  operations.filter((entry) => entry.risk === risk).length,
                ])
              )
            )}
          </p>
          {changes.length > 0 && (
            <p>{t("openapi.card.workflows", { count: workflowAccess.length })}</p>
          )}
        </div>
        {error !== null && (
          <p role="alert" className="text-xs text-destructive">
            {describe(error)}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {schemes.length > 0 && !paused && (
            <Button
              size="sm"
              variant={state === "needs-auth" ? "default" : "outline"}
              disabled={busy}
              onClick={() => setDialog("sign-in")}
            >
              {t("openapi.action.signIn")}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !canToggleServiceConnection(connection)}
            onClick={() => void toggle()}
          >
            {t(paused ? "actions.resume" : "actions.pause")}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label={t("openapi.more", { name })}>
                <MoreHorizontalIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {changes.length > 0 && (
                <DropdownMenuItem onSelect={() => setDialog("workflows")}>
                  {t("openapi.action.workflows")}
                </DropdownMenuItem>
              )}
              {(row.sourceKind !== "plugin" || offer) && (
                <DropdownMenuItem onSelect={() => setDialog("update")}>
                  {t("openapi.action.update")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem variant="destructive" onSelect={() => setDialog("remove")}>
                {t("openapi.action.remove")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </CardContent>
      {dialog === "sign-in" && usable && <OpenApiSignInDialog service={usable} onClose={close} />}
      {dialog === "workflows" && usable && (
        <OpenApiWorkflowAccessDialog service={usable} allowed={workflowAccess} onClose={close} />
      )}
      {dialog === "update" && (
        <OpenApiImportDialog replaces={service} offer={offer} onClose={close} />
      )}
      {dialog === "remove" && <OpenApiRemoveDialog service={service} onClose={close} />}
    </Card>
  )
}
