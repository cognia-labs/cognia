"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { PlusIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { useOpenApiServices } from "@/hooks/external-services/use-openapi-services"
import type { OfferedOpenApi } from "@/lib/external-services/openapi/plugin-source"
import { OpenApiCard } from "./openapi-card"
import { OpenApiImportDialog } from "./openapi-import-dialog"

/** The button that imports an API, with its steps. */
export function ImportOpenApiButton() {
  const t = useTranslations("settings.externalServices.openapi")
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <PlusIcon className="mr-2 size-4" />
        {t("import.button")}
      </Button>
      {open && <OpenApiImportDialog onClose={() => setOpen(false)} />}
    </>
  )
}

/** The APIs a person imported, and the ones plugins offer that wait for a review. */
export function OpenApiPanel() {
  const t = useTranslations("settings.externalServices.openapi")
  const { apis, offers } = useOpenApiServices()
  const [offer, setOffer] = useState<OfferedOpenApi | null>(null)
  if (apis.length === 0 && offers.length === 0) return null
  return (
    <section className="space-y-3" aria-labelledby="openapi-heading">
      <div className="space-y-0.5">
        <h3 id="openapi-heading" className="text-sm font-semibold">
          {t("section")}
        </h3>
        <p className="text-xs text-muted-foreground">{t("sectionHint")}</p>
      </div>
      {apis.length > 0 && (
        <div className="grid gap-3 lg:grid-cols-2">
          {apis.map((api) => (
            <OpenApiCard key={api.service.row.id} api={api} />
          ))}
        </div>
      )}
      {offers.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-medium">{t("offers.title")}</h4>
          <ul className="space-y-1">
            {offers.map((entry) => (
              <li
                key={`${entry.pluginId}:${entry.serviceId}:${entry.providerId}`}
                className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded border px-2 py-1.5"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm">{entry.definition.label}</p>
                  <p className="break-words text-xs text-muted-foreground">
                    {entry.definition.description ?? t("offers.from", { plugin: entry.pluginName })}
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => setOffer(entry)}>
                  {t("offers.setUp")}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {offer && <OpenApiImportDialog offer={offer} onClose={() => setOffer(null)} />}
    </section>
  )
}
