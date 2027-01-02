"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { CableIcon, GlobeIcon, PauseIcon, PlayIcon, PlusIcon } from "lucide-react"
import { toast } from "sonner"

import { canToggleServiceConnection } from "@/lib/external-services/suspension"
import { Surface } from "@/components/surface/surface"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { useServiceViews } from "@/hooks/external-services/use-service-views"
import { useSurfaceReach } from "@/hooks/platform/use-surface-reach"
import { useExternalServiceRuntimeProfile } from "@/hooks/plugins/use-external-service-runtime-profile"
import { connectBrowserSite } from "@/lib/external-services/providers/browser"
import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"
import type { ServiceProviderView } from "@/lib/external-services/service-view"
import { ServiceCard } from "./service-card"
import { ConnectionsPanel } from "./connections-panel"

const INSTALL_STEPS = ["install", "connect", "discover", "validate", "enable", "manage"] as const

export function ExternalServicesSection() {
  const t = useTranslations("settings.externalServices")
  const context = useExternalServiceRuntimeProfile()
  const testReach = useSurfaceReach({ capability: "sidecar", requirement: "desktop-shell" })
  const gateway = testReach.available ? "local" : context.gateway === "tauri" ? "paired" : "missing"
  const { serviceViews, orphans, testProvider, toggleConnection, provisionService, error } =
    useServiceViews(true, gateway)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [name, setName] = useState("")
  const [domains, setDomains] = useState("")
  const [loginStartUrl, setLoginStartUrl] = useState("")
  const [allowUploads, setAllowUploads] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  if (error) throw error

  const resetForm = () => {
    setName("")
    setDomains("")
    setLoginStartUrl("")
    setAllowUploads(false)
  }

  const submitWebsite = async () => {
    setSubmitting(true)
    try {
      await connectBrowserSite({
        name,
        domains: domains
          .split(",")
          .map((domain) => domain.trim())
          .filter(Boolean),
        runtimeTargetId: "local",
        loginStartUrl: loginStartUrl.trim() || undefined,
        allowUploads,
      })
      toast.success(t("website.connected"))
      resetForm()
      setDialogOpen(false)
    } catch (error) {
      toast.error(
        t("website.failed", { reason: error instanceof Error ? error.message : String(error) })
      )
    } finally {
      setSubmitting(false)
    }
  }

  const toggle = (connection: ServiceConnection) => {
    void toggleConnection(connection).catch(() => toast.error(t("connections.failed")))
  }

  const provision = (pluginId: string) => {
    void provisionService(pluginId).catch(() => toast.error(t("connections.failed")))
  }

  const toggleProvider = (provider: ServiceProviderView) => {
    if (provider.connection) toggle(provider.connection)
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <CableIcon className="size-5" />
            {t("title")}
          </h2>
          <p className="max-w-3xl text-sm text-muted-foreground">{t("description")}</p>
        </div>
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogTrigger asChild>
            <Button>
              <PlusIcon className="mr-2 size-4" />
              {t("website.connect")}
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("website.title")}</DialogTitle>
              <DialogDescription>{t("website.description")}</DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="external-service-name">{t("website.name")}</Label>
                <Input
                  id="external-service-name"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t("website.namePlaceholder")}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="external-service-domains">{t("website.domains")}</Label>
                <Input
                  id="external-service-domains"
                  value={domains}
                  onChange={(event) => setDomains(event.target.value)}
                  placeholder={t("website.domainsPlaceholder")}
                />
                <p className="text-xs text-muted-foreground">{t("website.domainsHint")}</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="external-service-login">{t("website.loginUrl")}</Label>
                <Input
                  id="external-service-login"
                  value={loginStartUrl}
                  onChange={(event) => setLoginStartUrl(event.target.value)}
                  placeholder={t("website.loginUrlPlaceholder")}
                />
              </div>
              <Surface className="flex items-center justify-between gap-3 rounded-lg border border-transparent bg-muted/50 p-3">
                <div>
                  <Label htmlFor="external-service-uploads">{t("website.uploads")}</Label>
                  <p className="text-xs text-muted-foreground">{t("website.uploadsHint")}</p>
                </div>
                <Switch
                  id="external-service-uploads"
                  checked={allowUploads}
                  onCheckedChange={setAllowUploads}
                />
              </Surface>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setDialogOpen(false)}>
                {t("actions.cancel")}
              </Button>
              <Button
                onClick={submitWebsite}
                disabled={submitting || !name.trim() || !domains.trim()}
              >
                {submitting ? t("actions.connecting") : t("actions.create")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>

      <ol className="grid gap-2 md:grid-cols-3 xl:grid-cols-6" aria-label={t("flow.ariaLabel")}>
        {INSTALL_STEPS.map((step, index) => (
          <li key={step} className="rounded-lg border border-transparent bg-muted/50 p-3 text-xs">
            <span className="text-muted-foreground">{index + 1}</span>
            <p className="mt-1 font-medium">{t(`flow.${step}`)}</p>
          </li>
        ))}
      </ol>

      <ConnectionsPanel />

      <section className="space-y-3" aria-labelledby="external-services-heading">
        <h3 id="external-services-heading" className="text-sm font-semibold">
          {t("services.title")}
        </h3>
        {serviceViews.length === 0 ? (
          <p className="text-muted-foreground rounded-lg border border-dashed p-8 text-center text-sm">
            {t("services.empty")}
          </p>
        ) : (
          <div className="grid gap-3 lg:grid-cols-2">
            {serviceViews.map((service) => (
              <ServiceCard
                key={service.key}
                service={service}
                onToggleProvider={toggleProvider}
                onTestProvider={(provider) => void testProvider(provider)}
                onProvision={() => provision(service.pluginId)}
              />
            ))}
          </div>
        )}
      </section>

      {/* Websites the user connected by hand have no catalog definition, and a
       * row orphaned by a removed plugin has nothing left to group under. Both
       * would disappear from a purely catalog-driven render, so they keep a
       * section of their own where they can still be paused or cleaned up. */}
      {orphans.length > 0 && (
        <section className="space-y-3" aria-labelledby="orphan-connections-heading">
          <div className="space-y-0.5">
            <h3 id="orphan-connections-heading" className="text-sm font-semibold">
              {t("orphans.title")}
            </h3>
            <p className="text-muted-foreground text-xs">{t("orphans.description")}</p>
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            {orphans.map((connection) => (
              <ConnectionCard
                key={connection.id}
                connection={connection}
                onToggle={() => toggle(connection)}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

function ConnectionCard({
  connection,
  onToggle,
}: {
  connection: ServiceConnection
  onToggle: () => void
}) {
  const t = useTranslations("settings.externalServices")
  const suspended = connection.status === "suspended"
  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2 text-sm">
              {connection.providerRef.kind === "browser" && <GlobeIcon className="size-4" />}
              {connection.accountLabel ?? connection.serviceId}
            </CardTitle>
            <p className="mt-1 text-xs text-muted-foreground">
              {t("connections.provider", { provider: connection.providerRef.kind })}
            </p>
          </div>
          <Badge variant={connection.status === "connected" ? "default" : "secondary"}>
            {t(`status.${connection.status}`)}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="flex items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1">
          {connection.enabledSurfaces.map((surface) => (
            <Badge key={surface} variant="outline">
              {t(`surface.${surface}`)}
            </Badge>
          ))}
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={onToggle}
          disabled={!canToggleServiceConnection(connection)}
        >
          {suspended ? (
            <PlayIcon className="mr-1 size-3.5" />
          ) : (
            <PauseIcon className="mr-1 size-3.5" />
          )}
          {suspended ? t("actions.resume") : t("actions.pause")}
        </Button>
      </CardContent>
    </Card>
  )
}
