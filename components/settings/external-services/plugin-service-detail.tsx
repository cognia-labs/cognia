"use client"

/**
 * One service of a plugin, with its connection methods as rows.
 *
 * The state and next step come from `lib/external-services/service-view.ts`.
 * This file only decides how they look, which is why every branch below is a
 * lookup rather than a condition.
 */

import Link from "next/link"
import { useFormatter, useTranslations } from "next-intl"

import { ActionList } from "@/components/surface/action-list"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import {
  serviceProviderStatusKey,
  serviceProviderTone,
  type ServiceEntry,
} from "@/hooks/external-services/use-service-entries"
import type { ServiceProviderView, ServiceView } from "@/lib/external-services/service-view"
import { canToggleServiceConnection } from "@/lib/external-services/suspension"
import { usePluginTranslations } from "@/lib/plugin/api/use-plugin-translations"
import { mcpHref } from "@/lib/settings/deep-link"
import { ServiceDetailFrame, ServiceSection, ServiceStatusChip } from "./service-detail-frame"

export interface PluginServiceDetailProps {
  entry: Extract<ServiceEntry, { kind: "service" }>
  /** Pause or resume the connection behind one method. */
  onToggleProvider: (provider: ServiceProviderView) => void
  onTestProvider: (provider: ServiceProviderView) => void
  /** Create the missing server behind a method again. */
  onProvision: () => void
}

export function PluginServiceDetail({ entry, ...actions }: PluginServiceDetailProps) {
  const t = useTranslations("settings.externalServices")
  const { service } = entry
  const translate = usePluginTranslations(service.pluginId)
  const key = `service.${service.serviceId}.description`
  const localized = translate(key)
  const description = localized === key ? service.description : localized

  return (
    <ServiceDetailFrame entry={entry} testId={`external-service-${service.serviceId}`}>
      {(description || service.skillIds.length > 0) && (
        <div className="space-y-1">
          {description && <p className="text-sm text-muted-foreground">{description}</p>}
          {service.skillIds.length > 0 && (
            <p className="text-xs text-muted-foreground">
              {t("services.skills", { count: service.skillIds.length })}
            </p>
          )}
        </div>
      )}
      <ServiceSection id="service-methods" title={t("services.providersLabel")}>
        <ActionList>
          {service.providers.map((provider) => (
            <ProviderRow
              key={provider.providerId}
              service={service}
              provider={provider}
              {...actions}
            />
          ))}
        </ActionList>
      </ServiceSection>
    </ServiceDetailFrame>
  )
}

function ProviderRow({
  service,
  provider,
  onToggleProvider,
  onTestProvider,
  onProvision,
}: {
  service: ServiceView
  provider: ServiceProviderView
} & Omit<PluginServiceDetailProps, "entry">) {
  const t = useTranslations("settings.externalServices")
  const tReason = useTranslations("mcp.hold.reason")
  const format = useFormatter()
  const { mcp, connection, state, action } = provider
  const label = connection?.accountLabel ?? provider.providerId
  const testId = `external-service-provider-${service.serviceId}-${provider.providerId}`

  // The hint explains a state the user cannot otherwise interpret. `pending` on
  // a managed MCP row does not mean "connecting", it means "waiting on you".
  const hint =
    action.kind === "review"
      ? t("services.reviewHint")
      : action.kind === "blocked-upstream"
        ? t("services.blockedUpstreamHint")
        : action.kind === "provision"
          ? t("services.provisionHint")
          : provider.kind === "mcp" && state === "suspended"
            ? t("services.pausedHint")
            : null
  const facts = [
    t(`services.providerKind.${provider.kind}`),
    provider.availability === "preview" && t("availability.preview"),
    connection &&
      connection.enabledSurfaces.length > 0 &&
      t("services.surfaces", {
        surfaces: format.list(connection.enabledSurfaces.map((surface) => t(`surface.${surface}`))),
      }),
  ].filter(Boolean)
  const checked =
    mcp &&
    (mcp.state === "verified"
      ? t("services.check.verified", { count: mcp.count! })
      : mcp.state === "failed" && mcp.refusal
        ? tReason(mcp.refusal)
        : mcp.state === "checking" ||
            mcp.state === "failed" ||
            mcp.state === "empty" ||
            mcp.state === "desktop"
          ? t(`services.check.${mcp.state}`)
          : null)

  return (
    <li
      className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-3 py-3"
      data-testid={testId}
      data-state={state}
      data-action={action.kind}
    >
      <div className="min-w-0 grow basis-64 space-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{label}</span>
          <ServiceStatusChip tone={serviceProviderTone(provider)}>
            {t(serviceProviderStatusKey(provider))}
          </ServiceStatusChip>
        </div>
        <p className="text-xs text-muted-foreground">{facts.join(" · ")}</p>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
        {checked && (
          <p role="status" className="text-xs text-muted-foreground">
            {checked}
          </p>
        )}
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {mcp?.testKey && (
          <Button
            size="sm"
            variant="ghost"
            disabled={mcp.state === "checking"}
            onClick={() => onTestProvider(provider)}
          >
            {t("services.action.test")}
          </Button>
        )}
        <NextStep provider={provider} onProvision={onProvision} testId={`${testId}-primary`} />
        {connection && action.kind !== "blocked-upstream" && action.kind !== "provision" && (
          <Switch
            checked={state !== "suspended"}
            disabled={!canToggleServiceConnection(connection)}
            aria-label={t("detail.use", { name: label })}
            data-testid={`${testId}-toggle`}
            onCheckedChange={() => onToggleProvider(provider)}
          />
        )}
      </div>
    </li>
  )
}

/**
 * The row's one next step.
 *
 * `review` and `manage` both lead to the MCP section rather than duplicating
 * the trust flow here. A managed server is created disabled and untrusted on
 * purpose, and `reviewMcpServer` deliberately does not enable anything, so a
 * "Connect" button here would either lie or quietly widen what the plugin can
 * do without the user seeing the tool list.
 */
function NextStep({
  provider: { action },
  onProvision,
  testId,
}: {
  provider: ServiceProviderView
  onProvision: () => void
  testId: string
}) {
  const t = useTranslations("settings.externalServices.services.action")
  if (action.kind === "review" || action.kind === "manage") {
    return (
      <Button
        asChild
        size="sm"
        variant={action.kind === "review" ? "default" : "outline"}
        data-testid={testId}
      >
        <Link href={mcpHref({ server: action.serverId })}>{t(action.kind)}</Link>
      </Button>
    )
  }
  if (action.kind === "provision") {
    return (
      <Button size="sm" variant="outline" onClick={onProvision} data-testid={testId}>
        {t("provision")}
      </Button>
    )
  }
  // `blocked-upstream` says so in its hint, the switch resumes a paused method,
  // and `none` has nothing to offer.
  return null
}
