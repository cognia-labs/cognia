"use client"

/**
 * Settings → Network Proxy → Network Details (formerly IP, N3 / N4 / N5 / N11).
 *
 * - Multi-provider fallback with 60s cache (`lib/network/ip-info.ts`).
 * - Immediate loading Skeleton on mount (fixes N4 15s blank-screen bug).
 * - Direct vs active proxy egress comparison on Tauri when a proxy is active
 *   (N5), sent only when asked for: it goes around the proxy, so the provider
 *   sees this machine's own address. The two routes succeed and fail on their
 *   own, and a change of network ends the comparison instead of repeating it.
 * - Local interfaces (kind + LAN IPv4/IPv6), active TUN/VPN tunnels, DNS
 *   servers, and one-click redacted network diagnostics copy (N5 / N6 / N11).
 * - Strictly gated behind `networkProxy.ipLookupEnabled` for public IP lookup.
 */

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { AlertTriangleIcon, ClipboardCopyIcon, GlobeIcon, RefreshCwIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"

import { useEgressIp, type EgressIp } from "@/hooks/use-egress-ip"
import { useNetworkSnapshot } from "@/hooks/use-network-snapshot"
import type { IpInfoResult } from "@/lib/network/ip-info"
import { isProxyActive } from "@/lib/network/proxy-config"
import { redactDiagnosticsText, redactIpAddress } from "@/lib/security/redact-diagnostics"
import { isTauri } from "@/lib/platform/detect"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { saveNetworkProxy, useNetworkProxy } from "@/stores/network-proxy"

export function NetworkIpInfoTab() {
  const t = useTranslations("settings.network")
  const cfg = useNetworkProxy()
  const { snapshot: netSnapshot, refresh: refreshSnapshot } = useNetworkSnapshot()

  const enabled = cfg.ipLookupEnabled
  const canCompare = enabled && isTauri() && isProxyActive(cfg)
  const [compareAsked, setCompareAsked] = useState(false)
  const comparing = canCompare && compareAsked
  const endComparison = useCallback(() => setCompareAsked(false), [])

  const active = useEgressIp({ enabled })
  const direct = useEgressIp({
    enabled: comparing,
    bypassProxy: true,
    onOutdated: endComparison,
  })

  const refresh = () => {
    active.refresh()
    if (comparing) direct.refresh()
    void refreshSnapshot()
  }

  const toggle = async (next: boolean) => {
    if (!next) endComparison()
    await saveNetworkProxy({ ipLookupEnabled: next })
  }

  const info = active.result?.ok ? active.result.info : null
  const directInfo = direct.result?.ok ? direct.result.info : null
  const loading = active.loading || direct.loading

  const copyRedactedDiagnostics = async () => {
    const lines = [
      `Reachability: ${netSnapshot.reachability} (${netSnapshot.connectionType}${netSnapshot.metered ? ", metered" : ""})`,
      `Proxy mode: ${cfg.mode}${isProxyActive(cfg) ? ` (${cfg.protocol})` : ""}`,
      info
        ? `Egress IP: ${redactIpAddress(info.ip)} (${[info.city, info.country, info.org].filter(Boolean).join(" · ")})`
        : null,
      directInfo
        ? `Direct IP: ${redactIpAddress(directInfo.ip)} (${[directInfo.city, directInfo.country].filter(Boolean).join(" · ")})`
        : null,
      netSnapshot.activeTunnels.length > 0
        ? `Tunnels: ${netSnapshot.activeTunnels.map((tun) => `${tun.name}:${tun.kind}`).join(", ")}`
        : null,
      netSnapshot.dnsServers
        ? `DNS: ${netSnapshot.dnsServers.map(redactIpAddress).join(", ")}`
        : null,
      netSnapshot.interfaces.length > 0
        ? `Interfaces: ${netSnapshot.interfaces
            .map(
              (iface) =>
                `${iface.name}(${iface.kind ?? "other"}${iface.ipv4?.[0] ? ` ${redactIpAddress(iface.ipv4[0])}` : ""})`
            )
            .join(", ")}`
        : null,
    ]
      .filter(Boolean)
      .join("\n")

    try {
      await writeClipboardText(redactDiagnosticsText(lines))
      toast.success(t("ipInfo.copySuccess"))
    } catch {
      toast.error(t("ipInfo.copyFailed"))
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3 rounded-md border p-3">
        <div className="space-y-0.5">
          <Label className="text-sm">{t("ipInfo.enableLabel")}</Label>
          <p className="text-xs text-muted-foreground">{t("ipInfo.enableHint")}</p>
        </div>
        <Switch
          checked={enabled}
          onCheckedChange={(v) => void toggle(v)}
          aria-label={t("ipInfo.enableLabel")}
        />
      </div>

      {!enabled && (
        <Card>
          <CardContent className="p-4 text-sm text-muted-foreground" data-testid="ip-info-disabled">
            {t("ipInfo.disabled")}
          </CardContent>
        </Card>
      )}

      {enabled && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <GlobeIcon className="size-4 text-muted-foreground" />
              <p className="text-sm font-medium">{t("ipInfo.heading")}</p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => void copyRedactedDiagnostics()}
                data-testid="ip-info-copy"
              >
                <ClipboardCopyIcon className="mr-1.5 size-3.5" aria-hidden />
                {t("ipInfo.copyDiagnostics")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={refresh}
                disabled={loading}
                aria-label={t("ipInfo.refresh")}
              >
                <RefreshCwIcon className={loading ? "size-4 animate-spin" : "size-4"} />
                {t("ipInfo.refresh")}
              </Button>
            </div>
          </div>

          <div className={comparing ? "grid grid-cols-1 gap-3 lg:grid-cols-2" : "space-y-3"}>
            <EgressColumn
              title={t("ipInfo.proxiedCardTitle")}
              badge={t("ipInfo.proxiedCardBadge")}
              egress={active}
              failure={(error) => t("ipInfo.error", { error })}
              t={t}
              testId="ip-info"
            />
            {comparing && (
              <EgressColumn
                title={t("ipInfo.directCardTitle")}
                badge={t("ipInfo.directCardBadge")}
                egress={direct}
                failure={(error) => t("ipInfo.directError", { error })}
                t={t}
                testId="ip-info-direct"
              />
            )}
          </div>

          {canCompare && !comparing && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3">
              <p className="min-w-0 flex-1 text-xs text-muted-foreground">
                {t("ipInfo.compareHint")}
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setCompareAsked(true)}
                data-testid="ip-info-compare"
              >
                {t("ipInfo.compare")}
              </Button>
            </div>
          )}
        </>
      )}

      {(netSnapshot.interfaces.length > 0 ||
        netSnapshot.activeTunnels.length > 0 ||
        netSnapshot.dnsServers !== undefined) && (
        <Card data-testid="ip-info-local-network">
          <CardContent className="space-y-3 p-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium">{t("ipInfo.interfacesHeading")}</p>
              {netSnapshot.dnsServers !== undefined && (
                <span className="font-mono text-muted-foreground" data-testid="ip-info-dns">
                  {t("ipInfo.dnsLabel")}:{" "}
                  {netSnapshot.dnsServers?.join(", ") || t("ipInfo.dnsUnknown")}
                </span>
              )}
            </div>
            {netSnapshot.activeTunnels.length > 0 && (
              <p className="text-muted-foreground">
                {t("ipInfo.tunnelsActive", {
                  names: netSnapshot.activeTunnels
                    .map((tun) => {
                      const address = tun.ipv4?.[0] ?? tun.ipv6?.[0]
                      return address
                        ? `${tun.name} (${tun.kind} · ${address})`
                        : `${tun.name} (${tun.kind})`
                    })
                    .join(", "),
                })}
              </p>
            )}
            {netSnapshot.interfaces.length > 0 && (
              <div className="divide-y">
                {netSnapshot.interfaces.map((iface) => (
                  <div
                    key={iface.name}
                    className="flex flex-wrap items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
                  >
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-medium">{iface.name}</span>
                      {iface.kind && (
                        <Badge variant="secondary" className="text-[10px]">
                          {t(`ipInfo.interfacesKind.${iface.kind}`)}
                        </Badge>
                      )}
                    </div>
                    <span className="font-mono text-muted-foreground">
                      {[...(iface.ipv4 ?? []), ...(iface.ipv6 ?? []).slice(0, 1)].join(" · ") ||
                        "—"}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}

/** What one route says about itself, whatever the other one says. */
function EgressColumn({
  title,
  badge,
  egress: { result, loading },
  failure,
  t,
  testId,
}: {
  title: string
  badge: string
  egress: EgressIp
  failure: (error: string) => string
  t: ReturnType<typeof useTranslations>
  testId: string
}) {
  if (!result) {
    return loading ? (
      <div className="space-y-2" data-testid={`${testId}-loading`}>
        <p className="text-xs text-muted-foreground">{t("ipInfo.loading")}</p>
        <Skeleton className="h-36 w-full" />
      </div>
    ) : null
  }
  if (!result.ok) {
    return (
      <Card>
        <CardContent className="space-y-2 p-4">
          <span className="text-xs font-medium">{title}</span>
          <div className="flex items-center gap-2 text-sm text-destructive">
            <AlertTriangleIcon className="size-4 shrink-0" />
            <span className="min-w-0 break-words" data-testid={`${testId}-error`}>
              {failure(result.error)}
            </span>
          </div>
        </CardContent>
      </Card>
    )
  }
  return <IpSummaryCard title={title} badge={badge} result={result} t={t} testId={testId} />
}

function IpSummaryCard({
  title,
  badge,
  result: { info, provider },
  t,
  testId,
}: {
  title: string
  badge: string
  result: Extract<IpInfoResult, { ok: true }>
  t: ReturnType<typeof useTranslations>
  testId: string
}) {
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium">{title}</span>
          <div className="flex flex-wrap items-center gap-1">
            {provider && (
              <Badge variant="outline" className="text-[10px]">
                {t("ipInfo.providerBadge", { provider })}
              </Badge>
            )}
            <Badge variant="secondary" className="text-[10px]">
              {badge}
            </Badge>
          </div>
        </div>
        <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2" data-testid={testId}>
          <IpField label={t("ipInfo.fields.ip")} value={info.ip} mono />
          <IpField label={t("ipInfo.fields.hostname")} value={info.hostname} mono />
          <IpField label={t("ipInfo.fields.city")} value={info.city} />
          <IpField label={t("ipInfo.fields.region")} value={info.region} />
          <IpField label={t("ipInfo.fields.country")} value={info.country} />
          <IpField label={t("ipInfo.fields.postal")} value={info.postal} />
          <IpField label={t("ipInfo.fields.org")} value={info.org} />
          <IpField label={t("ipInfo.fields.loc")} value={info.loc} mono />
          <IpField label={t("ipInfo.fields.timezone")} value={info.timezone} />
        </dl>
      </CardContent>
    </Card>
  )
}

function IpField({ label, value, mono }: { label: string; value?: string; mono?: boolean }) {
  if (!value) return null
  return (
    <div className="flex flex-col">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={mono ? "font-mono break-all" : "break-all"}>{value}</dd>
    </div>
  )
}
