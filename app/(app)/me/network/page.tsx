"use client"

/**
 * Mobile Network page (N7 / N9).
 *
 * Previously wrapped entirely in `<PairedOnly>`, locking unpaired phones out of
 * diagnosing their own network when trying to pair with a desktop host. Local
 * connectivity, metered status, optional redacted public egress IP, live
 * signaling relay RTT probe, and redacted diagnostics copy are now ALWAYS
 * available; only host-mirrored rendezvous/proxy details require pairing.
 */

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { ClipboardCopyIcon, MonitorSmartphoneIcon, ZapIcon } from "lucide-react"

import { MeSection } from "@/components/mobile/me/me-section"
import { PairedOnly } from "@/components/mobile/me/paired-only"
import { displaySignalingUrl, RendezvousCard } from "@/components/mobile/me/rendezvous-card"
import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { NetworkQualityChip } from "@/components/shell/network-quality-chip"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item"
import { useCompanionConfig } from "@/hooks/companion/use-companion-config"
import { getStatus, subscribe, type NetworkStatus } from "@/lib/capacitor/network"
import { fetchIpInfo, type IpInfo } from "@/lib/network/ip-info"
import { isConnectionMetered } from "@/lib/network/network-snapshot"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { relayHealthUrl } from "@/lib/signaling/relay-health"
import { DEFAULT_SIGNALING_URL } from "@/lib/signaling/types"
import { redactDiagnosticsText, redactIpAddress } from "@/lib/security/redact-diagnostics"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { useConfiguredSignalingUrl, useNetworkProxy } from "@/stores/network-proxy"

type ProbeState =
  { kind: "idle" } | { kind: "probing" } | { kind: "ok"; latencyMs: number } | { kind: "failed" }

async function probeRelayHealth(healthUrl: string): Promise<ProbeState> {
  const started = Date.now()
  try {
    const res = await proxyFetch(healthUrl, { method: "HEAD", timeout: 8_000 })
    const reachable =
      res.ok === true || (typeof res.status === "number" && res.status >= 200 && res.status < 400)
    return reachable
      ? { kind: "ok", latencyMs: Math.max(1, Date.now() - started) }
      : { kind: "failed" }
  } catch {
    return { kind: "failed" }
  }
}

function NetworkBody() {
  const t = useTranslations("mobile.network")
  const { paired } = useCompanionConfig()
  const proxySettings = useNetworkProxy()
  const configuredSignalingUrl = useConfiguredSignalingUrl()
  const ipLookupEnabled = proxySettings.ipLookupEnabled
  const signalingUrl = configuredSignalingUrl?.trim() || DEFAULT_SIGNALING_URL
  const mountedRef = useRef(true)

  const [status, setStatus] = useState<NetworkStatus | null>(null)
  const [egress, setEgress] = useState<IpInfo | null>(null)
  const [probe, setProbe] = useState<ProbeState>({ kind: "idle" })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    let active = true
    let unsub: (() => void) | undefined
    void getStatus().then((res) => {
      if (active && res.kind !== "error") setStatus(res.status)
    })
    void subscribe((s) => {
      if (active) setStatus(s)
    }).then((u) => {
      if (active) unsub = u
      else u()
    })
    return () => {
      active = false
      unsub?.()
    }
  }, [])

  useEffect(() => {
    if (!ipLookupEnabled) return
    let active = true
    void fetchIpInfo().then((res) => {
      if (active && res.ok) setEgress(res.info)
    })
    return () => {
      active = false
    }
  }, [ipLookupEnabled])

  const connected = status?.connected ?? false
  const type = status?.connectionType ?? "unknown"
  const metered = isConnectionMetered(type)

  const visibleEgress = ipLookupEnabled ? egress : null

  const runRelayProbe = async () => {
    const health = relayHealthUrl(signalingUrl)
    if (!health) {
      setProbe({ kind: "failed" })
      return
    }
    setProbe({ kind: "probing" })
    const outcome = await probeRelayHealth(health)
    if (mountedRef.current) setProbe(outcome)
  }

  const copyDiagnostics = async () => {
    const lines = [
      `Connected: ${connected ? "online" : "offline"}`,
      `Connection type: ${type}${metered ? " (metered)" : ""}`,
      `Paired: ${paired ? "yes" : "no"}`,
      visibleEgress
        ? `Public egress: ${redactIpAddress(visibleEgress.ip)}${visibleEgress.country ? ` (${visibleEgress.country})` : ""}`
        : null,
      probe.kind === "ok"
        ? `Relay RTT: ${probe.latencyMs} ms`
        : probe.kind === "failed"
          ? "Relay RTT: unreachable"
          : null,
    ]
      .filter(Boolean)
      .join("\n")
    try {
      await writeClipboardText(redactDiagnosticsText(lines))
      toast.success(t("connectivity.copySuccess"))
    } catch {
      toast.error(t("connectivity.copyFailed"))
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-2 px-1">
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground" data-testid="network-intro">
            {t("intro")}
          </p>
          <NetworkQualityChip
            rttMs={probe.kind === "ok" ? probe.latencyMs : null}
            probeOk={probe.kind === "ok" ? true : probe.kind === "failed" ? false : null}
          />
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 shrink-0 gap-1 px-2 text-xs"
          onClick={() => void copyDiagnostics()}
          data-testid="mobile-network-copy"
        >
          <ClipboardCopyIcon className="size-3.5" aria-hidden />
          {t("connectivity.copyDiagnostics")}
        </Button>
      </div>

      <MeSection
        title={t("connectivity.title")}
        description={t("connectivity.description")}
        withSeparators
        testid="me-section-network-connectivity"
      >
        <Item size="sm" data-testid="network-status">
          <ItemContent>
            <ItemTitle className="text-xs">{t("connectivity.statusLabel")}</ItemTitle>
          </ItemContent>
          <Badge variant={connected ? "default" : "outline"}>
            {connected ? t("connectivity.online") : t("connectivity.offline")}
          </Badge>
        </Item>
        <Item size="sm" data-testid="network-type">
          <ItemContent>
            <ItemTitle className="text-xs">{t("connectivity.typeLabel")}</ItemTitle>
          </ItemContent>
          <div className="flex items-center gap-1.5">
            <Badge variant="secondary">{t(`connectionType.${type}`)}</Badge>
            {metered && (
              <Badge variant="outline" data-testid="network-metered-badge">
                {t("connectivity.metered")}
              </Badge>
            )}
          </div>
        </Item>
        {visibleEgress && (
          <Item size="sm" data-testid="network-egress">
            <ItemContent>
              <ItemTitle className="text-xs">{t("connectivity.egressLabel")}</ItemTitle>
            </ItemContent>
            <span className="font-mono text-xs text-muted-foreground">
              {redactIpAddress(visibleEgress.ip)}
              {visibleEgress.country ? ` (${visibleEgress.country})` : ""}
            </span>
          </Item>
        )}
      </MeSection>

      <MeSection
        title={t("connectivity.probeHeading")}
        withSeparators
        testid="me-section-network-probe"
      >
        <Item size="sm" data-testid="network-relay-probe">
          <ItemContent>
            <ItemTitle className="text-xs">{t("connectivity.probeRelayLabel")}</ItemTitle>
            <ItemDescription className="break-all font-mono text-[11px]">
              {displaySignalingUrl(signalingUrl)}
            </ItemDescription>
          </ItemContent>
          <div className="flex items-center gap-2">
            {probe.kind === "ok" && (
              <Badge variant="secondary" className="font-mono" data-testid="network-relay-rtt">
                {probe.latencyMs} ms
              </Badge>
            )}
            {probe.kind === "failed" && (
              <Badge variant="destructive" data-testid="network-relay-failed">
                {t("connectivity.probeFailed")}
              </Badge>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2 text-xs"
              disabled={probe.kind === "probing"}
              onClick={() => void runRelayProbe()}
              data-testid="network-relay-probe-btn"
            >
              <ZapIcon className="size-3" aria-hidden />
              {probe.kind === "probing"
                ? t("connectivity.probeProbing")
                : t("connectivity.probeButton")}
            </Button>
          </div>
        </Item>
      </MeSection>

      {paired ? (
        <>
          <RendezvousCard />

          <MeSection title={t("proxy.title")} testid="me-section-network-proxy">
            <Item size="sm">
              <ItemContent>
                <ItemDescription>{t("proxy.description")}</ItemDescription>
              </ItemContent>
            </Item>
          </MeSection>

          <div
            className="flex items-start gap-3 rounded-xl border border-transparent bg-card px-3 py-3 text-xs text-muted-foreground shadow-(--card-shadow)"
            data-testid="network-manage-note"
          >
            <MonitorSmartphoneIcon className="mt-0.5 size-4 shrink-0" aria-hidden />
            <p>{t("manageOnDesktop")}</p>
          </div>
        </>
      ) : (
        <div className="space-y-2" data-testid="network-unpaired-host-section">
          <p className="px-1 text-xs text-muted-foreground">{t("connectivity.unpairedHostNote")}</p>
          <PairedOnly>
            <RendezvousCard />
          </PairedOnly>
        </div>
      )}
    </div>
  )
}

export default function MobileNetworkPage() {
  const t = useTranslations("mobile.network")
  return (
    <SubPageShell title={t("title")} backAria={t("backAria")} testid="mobile-network-page">
      <NetworkBody />
    </SubPageShell>
  )
}
