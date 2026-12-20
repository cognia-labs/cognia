"use client"

/**
 * Settings → Network Proxy → Network Details (formerly IP, N3 / N4 / N5 / N11).
 *
 * - Multi-provider fallback with 60s cache (`lib/network/ip-info.ts`).
 * - Immediate loading Skeleton on mount (fixes N4 15s blank-screen bug).
 * - Dual-route Direct vs Active Proxy egress comparison on Tauri when a proxy
 *   is active (N5).
 * - Local interfaces (kind + LAN IPv4/IPv6), active TUN/VPN tunnels, DNS
 *   servers, and one-click redacted network diagnostics copy (N5 / N6 / N11).
 * - Strictly gated behind `networkProxy.ipLookupEnabled` for public IP lookup.
 */

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { AlertTriangleIcon, ClipboardCopyIcon, GlobeIcon, RefreshCwIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"

import { useNetworkSnapshot } from "@/hooks/use-network-snapshot"
import { fetchIpInfo, type IpInfo, type IpInfoResult } from "@/lib/network/ip-info"
import { isProxyActive } from "@/lib/network/proxy-config"
import { redactDiagnosticsText, redactIpAddress } from "@/lib/security/redact-diagnostics"
import { isTauri } from "@/lib/platform/detect"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { useSettingsStore } from "@/stores/settings"
import { DEFAULT_NETWORK_PROXY_SETTINGS, type NetworkProxySettings } from "@/types/network/proxy"

export function NetworkIpInfoTab() {
  const t = useTranslations("settings.network")
  const settings = useSettingsStore((s) => s.settings?.networkProxy)
  const save = useSettingsStore((s) => s.save)
  const { snapshot: netSnapshot, refresh: refreshSnapshot } = useNetworkSnapshot()

  const cfg: NetworkProxySettings = settings ?? DEFAULT_NETWORK_PROXY_SETTINGS
  const enabled = cfg.ipLookupEnabled
  const compareDirect = isTauri() && isProxyActive(cfg)

  const [refreshing, setRefreshing] = useState(false)
  const [result, setResult] = useState<IpInfoResult | null>(null)
  const [directResult, setDirectResult] = useState<IpInfoResult | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = async () => {
    setRefreshing(true)
    try {
      const [proxied, direct] = await Promise.all([
        fetchIpInfo({ forceRefresh: true }),
        compareDirect
          ? fetchIpInfo({ bypassProxy: true, forceRefresh: true })
          : Promise.resolve(null),
        refreshSnapshot(),
      ])
      if (!mountedRef.current) return
      setResult(proxied)
      setDirectResult(direct)
    } finally {
      if (mountedRef.current) setRefreshing(false)
    }
  }

  // Auto-fetch on mount (and when flipped on). Initial pending state is derived
  // cleanly (`enabled && result === null`) so Skeleton renders immediately on
  // first paint without calling setState synchronously inside the effect (N4).
  useEffect(() => {
    if (!enabled) return
    let active = true
    void fetchIpInfo().then((r) => {
      if (active) setResult(r)
    })
    if (compareDirect) {
      void fetchIpInfo({ bypassProxy: true }).then((r) => {
        if (active) setDirectResult(r)
      })
    }
    return () => {
      active = false
    }
  }, [enabled, compareDirect])

  const toggle = async (next: boolean) => {
    if (!next) {
      setResult(null)
      setDirectResult(null)
    }
    await save({ networkProxy: { ...cfg, ipLookupEnabled: next } })
  }

  const info = enabled && result?.ok ? result.info : null
  const directInfo = enabled && compareDirect && directResult?.ok ? directResult.info : null
  const loading = refreshing || (enabled && result === null)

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
      netSnapshot.dnsServers.length > 0 ? `DNS: ${netSnapshot.dnsServers.join(", ")}` : null,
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
              {result?.ok && result.provider && (
                <Badge variant="outline" className="text-[11px]">
                  {t("ipInfo.providerBadge", { provider: result.provider })}
                </Badge>
              )}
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
                onClick={() => void refresh()}
                disabled={loading}
                aria-label={t("ipInfo.refresh")}
              >
                <RefreshCwIcon className={loading ? "size-4 animate-spin" : "size-4"} />
                {t("ipInfo.refresh")}
              </Button>
            </div>
          </div>

          {loading && !info && (
            <div className="space-y-2" data-testid="ip-info-loading">
              <p className="text-xs text-muted-foreground">{t("ipInfo.loading")}</p>
              <Skeleton className="h-36 w-full" />
            </div>
          )}

          {!loading && result && !result.ok && (
            <Card>
              <CardContent className="flex items-center gap-2 p-4 text-sm text-destructive">
                <AlertTriangleIcon className="size-4" />
                <span data-testid="ip-info-error">
                  {t("ipInfo.error", { error: result.error })}
                </span>
              </CardContent>
            </Card>
          )}

          {info && (
            <div className={directInfo ? "grid grid-cols-1 gap-3 lg:grid-cols-2" : "space-y-3"}>
              <IpSummaryCard
                title={t("ipInfo.proxiedCardTitle")}
                badge={t("ipInfo.proxiedCardBadge")}
                info={info}
                t={t}
                testId="ip-info"
              />
              {directInfo && (
                <IpSummaryCard
                  title={t("ipInfo.directCardTitle")}
                  badge={t("ipInfo.directCardBadge")}
                  info={directInfo}
                  t={t}
                  testId="ip-info-direct"
                />
              )}
            </div>
          )}
        </>
      )}

      {(netSnapshot.interfaces.length > 0 ||
        netSnapshot.activeTunnels.length > 0 ||
        netSnapshot.dnsServers.length > 0) && (
        <Card data-testid="ip-info-local-network">
          <CardContent className="space-y-3 p-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium">{t("ipInfo.interfacesHeading")}</p>
              {netSnapshot.dnsServers.length > 0 && (
                <span className="font-mono text-muted-foreground">
                  {t("ipInfo.dnsLabel")}: {netSnapshot.dnsServers.join(", ")}
                </span>
              )}
            </div>
            {netSnapshot.activeTunnels.length > 0 && (
              <p className="text-muted-foreground">
                {t("ipInfo.tunnelsActive", {
                  names: netSnapshot.activeTunnels
                    .map((tun) =>
                      tun.ipv4?.[0]
                        ? `${tun.name} (${tun.kind} · ${tun.ipv4[0]})`
                        : `${tun.name} (${tun.kind})`
                    )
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

function IpSummaryCard({
  title,
  badge,
  info,
  t,
  testId,
}: {
  title: string
  badge: string
  info: IpInfo
  t: (key: string) => string
  testId: string
}) {
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium">{title}</span>
          <Badge variant="secondary" className="text-[10px]">
            {badge}
          </Badge>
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
