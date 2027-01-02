"use client"

import { useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { MoreHorizontalIcon } from "lucide-react"
import type { ExternalServiceRisk } from "@cognia/plugin-contract/types/external-service"

import { ActionList } from "@/components/surface/action-list"
import { FactList, FactRow } from "@/components/surface/fact-list"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import { useOpenApiError } from "@/hooks/external-services/use-openapi-error"
import type { ServiceEntry } from "@/hooks/external-services/use-service-entries"
import type { CompiledOpenApiSecurityScheme } from "@/lib/external-services/openapi/compiler"
import { requiredOpenApiSchemes } from "@/lib/external-services/openapi/credentials"
import {
  listOpenApiWorkflowChanges,
  setOpenApiServicePaused,
  type OpenApiService,
} from "@/lib/external-services/openapi/services"
import { canToggleServiceConnection } from "@/lib/external-services/suspension"
import {
  ServiceDetailFrame,
  ServiceError,
  ServiceNote,
  ServiceSection,
} from "../service-detail-frame"
import { OpenApiImportDialog } from "./openapi-import-dialog"
import { OpenApiRemoveDialog } from "./openapi-remove-dialog"
import { OpenApiSignInDialog } from "./openapi-sign-in-dialog"
import { OpenApiWorkflowAccessDialog } from "./openapi-workflow-access-dialog"

type OpenDialog = "sign-in" | "workflows" | "update" | "remove"

const RISKS: readonly ExternalServiceRisk[] = ["read", "write", "destructive"]
/** As many operations as tell what the API is about; the rest are one click away. */
const FIRST_OPERATIONS = 6

const schemeKind = ({ type, scheme }: CompiledOpenApiSecurityScheme) =>
  type !== "http" ? "key" : scheme === "basic" ? "basic" : "bearer"

/** One imported API: whether it can be used now, what it may do, and the next step. */
export function OpenApiDetail({ entry }: { entry: Extract<ServiceEntry, { kind: "api" }> }) {
  const t = useTranslations("settings.externalServices")
  const format = useFormatter()
  const describe = useOpenApiError()
  const [dialog, setDialog] = useState<OpenDialog | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const { service, state, workflowAccess, offer } = entry.api
  const { row, connection } = service
  const usable = service.provider ? service : undefined
  const schemes = usable ? requiredOpenApiSchemes(usable.provider) : []
  const changes = usable ? listOpenApiWorkflowChanges(usable.provider) : []
  const paused = connection.status === "suspended"
  const close = () => setDialog(null)

  const toggle = async (on: boolean) => {
    setBusy(true)
    setError(null)
    try {
      await setOpenApiServicePaused(connection.id, !on)
    } catch (cause) {
      setError(cause)
    } finally {
      setBusy(false)
    }
  }

  return (
    <ServiceDetailFrame
      entry={entry}
      testId={`openapi-${connection.id}`}
      actions={
        <>
          {schemes.length > 0 && !paused && (
            <Button
              size="sm"
              variant={state === "needs-auth" ? "default" : "outline"}
              disabled={busy}
              onClick={() => setDialog("sign-in")}
            >
              {t(state === "needs-auth" ? "openapi.action.signIn" : "openapi.action.changeSignIn")}
            </Button>
          )}
          <Switch
            checked={!paused}
            disabled={busy || !canToggleServiceConnection(connection)}
            aria-label={t("detail.use", { name: entry.name })}
            onCheckedChange={(on) => void toggle(on)}
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t("detail.more", { name: entry.name })}
              >
                <MoreHorizontalIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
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
        </>
      }
    >
      {(error !== null || state !== "connected") && (
        <div className="space-y-2">
          {error !== null && <ServiceError>{describe(error)}</ServiceError>}
          {state !== "connected" && (
            <ServiceNote tone={entry.tone}>{t(`openapi.hint.${state}`)}</ServiceNote>
          )}
        </div>
      )}

      {usable && <Operations service={usable} />}

      {changes.length > 0 && (
        <ServiceSection
          id="openapi-workflows"
          title={t("openapi.action.workflows")}
          action={
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-xs"
              onClick={() => setDialog("workflows")}
            >
              {t("openapi.action.changeWorkflows")}
            </Button>
          }
        >
          <p className="text-xs text-muted-foreground">
            {t("openapi.workflows.summary", { count: workflowAccess.length })}
          </p>
        </ServiceSection>
      )}

      <ServiceSection id="openapi-facts" title={t("detail.facts")}>
        <FactList>
          <FactRow label={t("openapi.fact.addresses")} mono>
            {row.approvedOrigins.join(", ")}
          </FactRow>
          {usable && (
            <FactRow label={t("openapi.fact.signIn")}>
              {schemes.length === 0
                ? t("openapi.fact.noSignIn")
                : format.list(
                    schemes.map((scheme) => t(`openapi.fact.scheme.${schemeKind(scheme)}`)),
                    { type: "disjunction" }
                  )}
            </FactRow>
          )}
          {usable && (
            <FactRow label={t("openapi.fact.document")}>
              {t("openapi.review.document", {
                title: usable.provider.title,
                version: usable.provider.documentVersion,
              })}
            </FactRow>
          )}
          <FactRow label={t("openapi.fact.source")} mono={row.sourceKind === "url"}>
            {row.sourceKind === "url"
              ? row.sourceUrl
              : row.sourceKind === "file"
                ? t("openapi.fact.file")
                : (offer?.pluginName ?? row.pluginId)}
          </FactRow>
          <FactRow label={t("openapi.fact.reviewed")}>
            {format.dateTime(new Date(row.updatedAt), { dateStyle: "medium" })}
          </FactRow>
        </FactList>
      </ServiceSection>

      {dialog === "sign-in" && usable && <OpenApiSignInDialog service={usable} onClose={close} />}
      {dialog === "workflows" && usable && (
        <OpenApiWorkflowAccessDialog service={usable} allowed={workflowAccess} onClose={close} />
      )}
      {dialog === "update" && (
        <OpenApiImportDialog replaces={service} offer={offer} onClose={close} />
      )}
      {dialog === "remove" && <OpenApiRemoveDialog service={service} onClose={close} />}
    </ServiceDetailFrame>
  )
}

/** What the person allowed to be called. */
function Operations({ service: { row, provider } }: { service: OpenApiService }) {
  const t = useTranslations("settings.externalServices.openapi")
  const [all, setAll] = useState(false)
  const reviewed = provider.operations.flatMap((operation) => {
    const review = row.operations[operation.operationId]
    return review && !review.disabled ? [{ operation, risk: review.risk }] : []
  })
  const counts = RISKS.flatMap((risk) => {
    const count = reviewed.filter((entry) => entry.risk === risk).length
    return count > 0 ? [t(`fact.count.${risk}`, { count })] : []
  })
  return (
    <ServiceSection id="openapi-operations" title={t("fact.operations")} meta={counts.join(" · ")}>
      <ActionList className={all ? "max-h-96 overflow-y-auto" : undefined}>
        {(all ? reviewed : reviewed.slice(0, FIRST_OPERATIONS)).map(({ operation, risk }) => (
          <li
            key={operation.operationId}
            className="flex min-w-0 items-center gap-3 px-3 py-2 [contain-intrinsic-size:auto_2.25rem] [content-visibility:auto]"
          >
            <span className="w-12 shrink-0 font-mono text-[10px] font-medium text-muted-foreground">
              {operation.method}
            </span>
            <span className="min-w-0 flex-1 truncate text-xs">
              {operation.summary ?? operation.operationId}
              <span className="ml-2 font-mono text-[11px] text-muted-foreground">
                {operation.path}
              </span>
            </span>
            <span className="shrink-0 text-[11px] text-muted-foreground">{t(`risk.${risk}`)}</span>
          </li>
        ))}
      </ActionList>
      {reviewed.length > FIRST_OPERATIONS && (
        <Button
          size="sm"
          variant="ghost"
          className="mt-1.5 h-7 text-xs"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? t("fact.showLess") : t("fact.showAll", { count: reviewed.length })}
        </Button>
      )}
    </ServiceSection>
  )
}

/** An API a plugin offers that nobody set up yet. */
export function OpenApiOfferDetail({
  entry,
  onConnected,
}: {
  entry: Extract<ServiceEntry, { kind: "offer" }>
  onConnected: (connectionId: string) => void
}) {
  const t = useTranslations("settings.externalServices.openapi")
  const [open, setOpen] = useState(false)
  const { offer } = entry
  return (
    <ServiceDetailFrame
      entry={entry}
      testId={`openapi-offer-${offer.providerId}`}
      actions={
        <Button size="sm" onClick={() => setOpen(true)}>
          {t("offers.setUp")}
        </Button>
      }
    >
      {offer.definition.description && (
        <p className="text-sm text-muted-foreground">{offer.definition.description}</p>
      )}
      <ServiceNote>{t("offers.hint")}</ServiceNote>
      {open && (
        <OpenApiImportDialog
          offer={offer}
          onClose={() => setOpen(false)}
          onConnected={onConnected}
        />
      )}
    </ServiceDetailFrame>
  )
}
