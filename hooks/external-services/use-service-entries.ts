"use client"

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"

import { useAuthConnections } from "@/hooks/external-services/use-auth-connections"
import {
  useOpenApiServices,
  type ImportedOpenApi,
  type ImportedOpenApiState,
} from "@/hooks/external-services/use-openapi-services"
import { useServiceViews } from "@/hooks/external-services/use-service-views"
import {
  useWebsites,
  type Website,
  type WebsiteState,
} from "@/hooks/external-services/use-websites"
import { useSurfaceReach } from "@/hooks/platform/use-surface-reach"
import { useExternalServiceRuntimeProfile } from "@/hooks/plugins/use-external-service-runtime-profile"
import type { BrowserProfileRow } from "@/lib/db/browser-profiles"
import { browserSiteName } from "@/lib/db/browser-sites"
import type { ConnectionView } from "@/lib/external-services/connection-view"
import { USER_OPENAPI_OWNER } from "@/lib/external-services/openapi/catalog-projection"
import type { OfferedOpenApi } from "@/lib/external-services/openapi/plugin-source"
import type { ServiceProviderView, ServiceView } from "@/lib/external-services/service-view"

export const SERVICE_ENTRY_GROUPS = ["accounts", "services", "apis", "websites", "others"] as const
export type ServiceEntryGroup = (typeof SERVICE_ENTRY_GROUPS)[number]

/** `attention` waits for the person. `idle` is neither usable now nor asking for anything. */
export type ServiceEntryTone = "ready" | "attention" | "idle"

export type ServiceEntry = {
  id: string
  group: ServiceEntryGroup
  name: string
  /** What tells it apart from another entry of the same name. */
  detail: string
  tone: ServiceEntryTone
  status: string
} & (
  | { kind: "account"; view: ConnectionView }
  | { kind: "service"; service: ServiceView }
  | { kind: "api"; api: ImportedOpenApi }
  | { kind: "offer"; offer: OfferedOpenApi }
  | { kind: "website"; website: Website }
  | { kind: "kept"; kept: BrowserProfileRow[] }
  | { kind: "orphan"; connection: ServiceConnection }
)

/** The state of one connection method, as a key under `settings.externalServices`. */
export function serviceProviderStatusKey({ state, mcp, action }: ServiceProviderView) {
  if (action.kind === "blocked-upstream") return "availability.vendor-pending"
  if (state === "pending" && mcp && mcp.state !== "review" && mcp.state !== "missing")
    return "services.check.untested"
  if (state === "not-connected") return "services.state.not-connected"
  return `status.${state}` as const
}

export function serviceProviderTone({ state, action }: ServiceProviderView): ServiceEntryTone {
  if (state === "connected") return "ready"
  return action.kind === "review" || state === "needs-auth" || state === "degraded"
    ? "attention"
    : "idle"
}

/** The method that speaks for the service: a usable one, then one that waits for the person. */
export function leadingProvider({ providers }: ServiceView): ServiceProviderView | undefined {
  return (
    providers.find((provider) => serviceProviderTone(provider) === "ready") ??
    providers.find((provider) => serviceProviderTone(provider) === "attention") ??
    providers.find(({ action }) => action.kind !== "blocked-upstream") ??
    providers[0]
  )
}

const API_TONE: Record<ImportedOpenApiState, ServiceEntryTone> = {
  connected: "ready",
  "needs-auth": "attention",
  degraded: "attention",
  unreadable: "attention",
  "plugin-off": "idle",
  suspended: "idle",
  blocked: "idle",
  pending: "idle",
}

const WEBSITE_TONE: Record<WebsiteState, ServiceEntryTone> = {
  ready: "ready",
  "needs-auth": "attention",
  degraded: "attention",
  pending: "attention",
  unchecked: "idle",
  suspended: "idle",
}

/** Everything a person connected, or can set up, as one list in the order of the groups. */
export function useServiceEntries() {
  const t = useTranslations("settings.externalServices")
  const context = useExternalServiceRuntimeProfile()
  const testReach = useSurfaceReach({ capability: "sidecar", requirement: "desktop-shell" })
  const gateway = testReach.available ? "local" : context.gateway === "tauri" ? "paired" : "missing"
  const accounts = useAuthConnections()
  const views = useServiceViews(true, gateway)
  const openApis = useOpenApiServices()
  const sites = useWebsites()

  const entries = useMemo<ServiceEntry[]>(
    () => [
      ...accounts.rows.map((view): ServiceEntry => ({
        id: `account:${view.connection.id}`,
        group: "accounts",
        kind: "account",
        name: view.connection.accountLabel,
        detail: [view.providerLabel, view.connection.tenantLabel].filter(Boolean).join(" · "),
        tone: view.connection.status === "connected" ? "ready" : "attention",
        status: t(`connections.status.${view.connection.status}`),
        view,
      })),
      ...views.serviceViews
        // Imported APIs are entries of their own.
        .filter((service) => service.pluginId !== USER_OPENAPI_OWNER)
        .map((service): ServiceEntry => {
          const leading = leadingProvider(service)
          return {
            id: `service:${service.key}`,
            group: "services",
            kind: "service",
            name: service.label,
            detail: [
              ...new Set(service.providers.map(({ kind }) => t(`services.providerKind.${kind}`))),
            ].join(" · "),
            tone: leading ? serviceProviderTone(leading) : "idle",
            status: t(leading ? serviceProviderStatusKey(leading) : "services.state.not-connected"),
            service,
          }
        }),
      ...openApis.apis.map((api): ServiceEntry => ({
        id: `api:${api.service.connection.id}`,
        group: "apis",
        kind: "api",
        name: api.service.row.label,
        detail: api.service.row.approvedOrigins.map((url) => new URL(url).host).join(", "),
        tone: API_TONE[api.state],
        status: t(`openapi.state.${api.state}`),
        api,
      })),
      ...openApis.offers.map((offer): ServiceEntry => ({
        id: `offer:${offer.pluginId} ${offer.serviceId} ${offer.providerId}`,
        group: "apis",
        kind: "offer",
        name: offer.definition.label,
        detail: t("openapi.offers.from", { plugin: offer.pluginName }),
        tone: "idle",
        status: t("services.state.not-connected"),
        offer,
      })),
      ...sites.websites.map((website): ServiceEntry => ({
        id: `website:${website.site.id}`,
        group: "websites",
        kind: "website",
        name: browserSiteName(website.site),
        detail: website.site.providerRef.allowedDomains.join(", "),
        tone: WEBSITE_TONE[website.state],
        status: t(`website.state.${website.state}`),
        website,
      })),
      ...(sites.kept.length > 0
        ? [
            {
              id: "kept",
              group: "websites",
              kind: "kept",
              name: t("website.kept.title"),
              detail: t("website.kept.count", { count: sites.kept.length }),
              tone: "idle",
              status: "",
              kept: sites.kept,
            } satisfies ServiceEntry,
          ]
        : []),
      ...views.orphans
        // Websites and imported APIs are listed whether or not a plugin offers them.
        .filter(
          ({ providerRef }) => providerRef.kind !== "browser" && providerRef.kind !== "openapi"
        )
        .map((connection): ServiceEntry => ({
          id: `orphan:${connection.id}`,
          group: "others",
          kind: "orphan",
          name: connection.accountLabel ?? connection.serviceId,
          detail: t(`services.providerKind.${connection.providerRef.kind}`),
          tone: connection.status === "connected" ? "ready" : "idle",
          status: t(`status.${connection.status}`),
          connection,
        })),
    ],
    [
      accounts.rows,
      views.serviceViews,
      views.orphans,
      openApis.apis,
      openApis.offers,
      sites.websites,
      sites.kept,
      t,
    ]
  )

  return {
    entries,
    loading: accounts.loading || views.loading || openApis.loading || sites.loading,
    /** The parts of the account list that could not be read. */
    failed: accounts.failed,
    retry: accounts.retry,
    authProviders: accounts.providers,
    toggleConnection: views.toggleConnection,
    testProvider: views.testProvider,
    provisionService: views.provisionService,
    error: views.error,
  }
}
