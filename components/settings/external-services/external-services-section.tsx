"use client"

import { useRef, useState } from "react"
import { useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { ArrowLeftIcon, CableIcon, PlusIcon } from "lucide-react"
import { toast } from "sonner"

import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import {
  SettingsListDetail,
  useSettingsListDensity,
} from "@/components/settings/common/settings-master-detail"
import { SettingsEmptyState } from "@/components/settings/common/settings-section"
import { Button } from "@/components/ui/button"
import { LoadingRegion } from "@/components/ui/loading-region"
import { Skeleton } from "@/components/ui/skeleton"
import { useServiceEntries, type ServiceEntry } from "@/hooks/external-services/use-service-entries"
import { AccountDetail } from "./account-detail"
import { ConnectDialog, ConnectOptions, type ConnectOptionsProps } from "./connect-options"
import { KeptBrowserData } from "./kept-browser-data"
import { OpenApiDetail, OpenApiOfferDetail } from "./openapi/openapi-detail"
import { OpenApiImportDialog } from "./openapi/openapi-import-dialog"
import { OrphanDetail } from "./orphan-detail"
import { PluginServiceDetail } from "./plugin-service-detail"
import { ServiceError } from "./service-detail-frame"
import { ServiceList, visibleServiceEntries, type ServiceFilter } from "./service-list"
import { WebsiteDetail } from "./website-detail"
import { WebsiteFormDialog } from "./website-form-dialog"

type Connecting = "choose" | "api" | "website"
type Services = ReturnType<typeof useServiceEntries>

/** Accounts, plugin services, imported APIs and websites in one list, with one of them open. */
export function ExternalServicesSection() {
  const t = useTranslations("settings.externalServices")
  const linked = useSearchParams().get("service")
  const services = useServiceEntries()
  const { entries, loading, failed, retry, authProviders, error } = services
  const [connecting, setConnecting] = useState<Connecting | null>(null)
  // `undefined` until the person chooses, which leaves the choice to the link.
  // `null` is the way back to the list where only one column fits.
  const [chosen, setChosen] = useState<string | null>()

  if (error) throw error

  const selected =
    chosen === undefined
      ? entries.find((entry) => entry.kind === "service" && entry.service.serviceId === linked)
      : entries.find((entry) => entry.id === chosen)
  const connected = entries.filter((entry) => entry.tone === "ready").length
  const close = () => setConnecting(null)
  const show = (id: string) => {
    setChosen(id)
    close()
  }
  const options: ConnectOptionsProps = {
    providers: authProviders,
    onApi: () => setConnecting("api"),
    onWebsite: () => setConnecting("website"),
    onAccount: (id) => show(`account:${id}`),
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      data-testid="external-services-panel"
    >
      <FeaturePageHeader
        headingLevel={2}
        icon={<CableIcon />}
        title={t("title")}
        description={t("description")}
        summary={
          entries.length > 0 ? (
            <span className="tabular-nums">{t("connectedCount", { count: connected })}</span>
          ) : undefined
        }
        primaryAction={{
          id: "connect",
          label: t("connect.button"),
          icon: PlusIcon,
          onSelect: () => setConnecting("choose"),
          testId: "external-services-connect",
        }}
      />

      <div className="flex min-h-0 flex-1 flex-col gap-3 pt-4">
        {failed.length > 0 && (
          <ServiceError>
            <span className="flex flex-wrap items-center justify-between gap-2">
              <span>{failed.map((part) => t(`connections.unread.${part}`)).join(" ")}</span>
              <Button variant="outline" size="sm" className="h-7 text-xs" onClick={retry}>
                {t("connections.retry")}
              </Button>
            </span>
          </ServiceError>
        )}
        <LoadingRegion
          loading={loading && entries.length === 0}
          label={t("loading")}
          className="flex min-h-0 flex-1 flex-col"
          fallback={
            <div className="grid min-h-0 flex-1 gap-4 sm:grid-cols-[300px_1fr]">
              <Skeleton className="h-full min-h-40 rounded-lg" />
              <Skeleton className="hidden h-full rounded-lg sm:block" />
            </div>
          }
        >
          {entries.length > 0 ? (
            <SettingsListDetail
              listWidth={320}
              splitAt={720}
              className="min-h-0 flex-1"
              data-testid="external-services-list-detail"
            >
              <ServicesPane services={services} selected={selected} onSelect={setChosen} />
            </SettingsListDetail>
          ) : loading ? null : (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto w-full max-w-md pb-6">
                <SettingsEmptyState
                  icon={<CableIcon />}
                  title={t("empty.title")}
                  description={t("empty.description")}
                />
                <ConnectOptions {...options} />
              </div>
            </div>
          )}
        </LoadingRegion>
      </div>

      {connecting === "choose" && <ConnectDialog {...options} onClose={close} />}
      {connecting === "api" && (
        <OpenApiImportDialog onClose={close} onConnected={(id) => show(`api:${id}`)} />
      )}
      {connecting === "website" && (
        <WebsiteFormDialog onClose={close} onConnected={(id) => show(`website:${id}`)} />
      )}
    </div>
  )
}

/** Side by side where both fit, otherwise the list and the chosen entry take turns. */
function ServicesPane({
  services,
  selected,
  onSelect,
}: {
  services: Services
  selected?: ServiceEntry
  onSelect: (id: string | null) => void
}) {
  const t = useTranslations("settings.externalServices")
  const stacked = useSettingsListDensity() === "stacked"
  const [query, setQuery] = useState("")
  const [filter, setFilter] = useState<ServiceFilter>("all")
  const listRef = useRef<HTMLElement>(null)
  const { entries } = services
  const shown = selected ?? (stacked ? undefined : entries[0])

  const back = (from: ServiceEntry) => {
    onSelect(null)
    // The button that held the focus is gone once the list is back.
    requestAnimationFrame(() =>
      listRef.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(from.id)}"]`)?.focus()
    )
  }

  return (
    <>
      {(!stacked || !shown) && (
        <ServiceList
          ref={listRef}
          className={stacked ? "row-span-2" : undefined}
          entries={entries}
          visible={visibleServiceEntries(entries, query, filter)}
          activeId={shown?.id}
          query={query}
          filter={filter}
          onQuery={setQuery}
          onFilter={setFilter}
          onSelect={(entry) => onSelect(entry.id)}
        />
      )}
      {shown && (
        <div className={stacked ? "row-span-2 flex min-h-0 min-w-0 flex-col gap-2" : "contents"}>
          {stacked && (
            <Button
              // The chosen row, which held the focus, is gone.
              autoFocus
              variant="ghost"
              size="sm"
              className="-ml-2 shrink-0 self-start"
              onClick={() => back(shown)}
            >
              <ArrowLeftIcon aria-hidden />
              {t("list.back")}
            </Button>
          )}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-transparent bg-card shadow-(--card-shadow)">
            <EntryDetail key={shown.id} entry={shown} services={services} onSelect={onSelect} />
          </div>
        </div>
      )}
    </>
  )
}

function EntryDetail({
  entry,
  services: { toggleConnection, testProvider, provisionService },
  onSelect,
}: {
  entry: ServiceEntry
  services: Services
  onSelect: (id: string) => void
}) {
  const t = useTranslations("settings.externalServices")
  const attempt = (action: Promise<unknown>) =>
    void action.catch(() => toast.error(t("connections.failed")))

  switch (entry.kind) {
    case "account":
      return <AccountDetail entry={entry} />
    case "service":
      return (
        <PluginServiceDetail
          entry={entry}
          onToggleProvider={({ connection }) => connection && attempt(toggleConnection(connection))}
          onTestProvider={(provider) => void testProvider(provider)}
          onProvision={() => attempt(provisionService(entry.service.pluginId))}
        />
      )
    case "api":
      return <OpenApiDetail entry={entry} />
    case "offer":
      return <OpenApiOfferDetail entry={entry} onConnected={(id) => onSelect(`api:${id}`)} />
    case "website":
      return <WebsiteDetail entry={entry} />
    case "kept":
      return <KeptBrowserData entry={entry} />
    case "orphan":
      return (
        <OrphanDetail entry={entry} onToggle={() => attempt(toggleConnection(entry.connection))} />
      )
  }
}
