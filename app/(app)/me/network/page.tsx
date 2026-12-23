"use client"

/**
 * Mobile Network page (N7 / N9).
 *
 * Previously wrapped entirely in `<PairedOnly>`, locking unpaired phones out of
 * diagnosing their own network when trying to pair with a desktop host. Local
 * connectivity, metered status, optional redacted public egress IP, live
 * signaling relay RTT probe, and redacted diagnostics copy are now ALWAYS
 * available; only host-mirrored rendezvous/proxy details require pairing.
 *
 * This device's connection, the relay and the paired desktop are three
 * separate states: a reachable relay says nothing about the desktop.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"
import { ClipboardCopyIcon, MonitorSmartphoneIcon, ZapIcon } from "lucide-react"

import { CONNECTION_STATE_META } from "@/components/mobile/connection-state-badge"
import { MeSection } from "@/components/mobile/me/me-section"
import { PairedOnly } from "@/components/mobile/me/paired-only"
import { displaySignalingUrl, RendezvousCard } from "@/components/mobile/me/rendezvous-card"
import { SubPageShell } from "@/components/mobile/me/sub-page-shell"
import { NetworkQualityChip } from "@/components/shell/network-quality-chip"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item"
import { useCompanionConfig } from "@/hooks/companion/use-companion-config"
import { useConnectionState } from "@/hooks/companion/use-connection-state"
import { useEgressIp } from "@/hooks/use-egress-ip"
import { useNetworkSnapshot } from "@/hooks/use-network-snapshot"
import { onNetworkPathChange } from "@/lib/network/proxy-events"
import { proxyFetch } from "@/lib/network/proxy-fetch"
import { relayHealthUrl } from "@/lib/signaling/relay-health"
import { DEFAULT_SIGNALING_URL } from "@/lib/signaling/types"
import { redactDiagnosticsText, redactIpAddress } from "@/lib/security/redact-diagnostics"
import { writeClipboardText } from "@/lib/tauri/clipboard"
import { cn } from "@/lib/utils"
import { useConfiguredSignalingUrl, useNetworkProxy } from "@/stores/network-proxy"

interface RelaySample {
  /** `null` when the relay did not answer. */
  latencyMs: number | null
  at: number
  /** The relay address it was taken from. */
  url: string
  /** The network has changed since. */
  stale: boolean
}

/** One request at a time to the relay's health address, only when asked. */
function useRelayProbe(signalingUrl: string) {
  const [probing, setProbing] = useState(false)
  const [sample, setSample] = useState<RelaySample | null>(null)
  const running = useRef<AbortController | null>(null)

  useEffect(() => {
    const stop = onNetworkPathChange(() => {
      running.current?.abort()
      setProbing(false)
      setSample((last) => last && { ...last, stale: true })
    })
    return () => {
      stop()
      running.current?.abort()
    }
  }, [])

  const run = useCallback(async () => {
    const own = new AbortController()
    running.current?.abort()
    running.current = own
    setProbing(true)
    const started = Date.now()
    const health = relayHealthUrl(signalingUrl)
    const reachable =
      health !== null &&
      (await proxyFetch(health, { method: "HEAD", timeout: 8_000, signal: own.signal }).then(
        (res) => res.status >= 200 && res.status < 400,
        () => false
      ))
    if (own.signal.aborted) return
    const at = Date.now()
    setSample({
      latencyMs: reachable ? Math.max(1, at - started) : null,
      at,
      url: signalingUrl,
      stale: false,
    })
    setProbing(false)
  }, [signalingUrl])

  return { probing, sample: sample?.url === signalingUrl ? sample : null, run }
}

function NetworkBody() {
  const t = useTranslations("mobile.network")
  const { paired } = useCompanionConfig()
  const proxySettings = useNetworkProxy()
  const configuredSignalingUrl = useConfiguredSignalingUrl()
  const signalingUrl = configuredSignalingUrl?.trim() || DEFAULT_SIGNALING_URL

  const tConnection = useTranslations("mobile.connectionState")
  const format = useFormatter()
  const { snapshot } = useNetworkSnapshot()
  const { connected, connectionType: type, metered } = snapshot
  const { result: lookup } = useEgressIp({ enabled: proxySettings.ipLookupEnabled })
  const egress = lookup?.ok ? lookup.info : null
  const hostState = useConnectionState()
  const host = paired && hostState ? CONNECTION_STATE_META[hostState] : null
  const { probing, sample, run: runRelayProbe } = useRelayProbe(signalingUrl)
  const current = sample && !sample.stale ? sample : null

  const copyDiagnostics = async () => {
    const lines = [
      `Connected: ${connected ? "online" : "offline"}`,
      `Connection type: ${type}${metered ? " (metered)" : ""}`,
      `Paired: ${paired ? "yes" : "no"}`,
      host ? `Paired desktop: ${hostState}` : null,
      egress
        ? `Public egress: ${redactIpAddress(egress.ip)}${egress.country ? ` (${egress.country})` : ""}`
        : null,
      sample
        ? `Relay: ${sample.latencyMs === null ? "unreachable" : `${sample.latencyMs} ms`} at ${new Date(sample.at).toISOString()}${sample.stale ? " (before the network changed)" : ""}`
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
            rttMs={current?.latencyMs ?? null}
            probeOk={current ? current.latencyMs !== null : null}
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
        {egress && (
          <Item size="sm" data-testid="network-egress">
            <ItemContent>
              <ItemTitle className="text-xs">{t("connectivity.egressLabel")}</ItemTitle>
            </ItemContent>
            <span className="font-mono text-xs text-muted-foreground">
              {redactIpAddress(egress.ip)}
              {egress.country ? ` (${egress.country})` : ""}
            </span>
          </Item>
        )}
        {host && (
          <Item size="sm" data-testid="network-host">
            <ItemContent>
              <ItemTitle className="text-xs">{t("connectivity.hostLabel")}</ItemTitle>
            </ItemContent>
            <Badge variant="outline" className={host.tone}>
              {tConnection(host.labelKey)}
            </Badge>
          </Item>
        )}
      </MeSection>

      <MeSection
        title={t("connectivity.probeHeading")}
        description={t("connectivity.probeDescription")}
        withSeparators
        testid="me-section-network-probe"
      >
        <Item size="sm" data-testid="network-relay-probe">
          <ItemContent>
            <ItemTitle className="text-xs">{t("connectivity.probeRelayLabel")}</ItemTitle>
            <ItemDescription className="break-all font-mono text-[11px]">
              {displaySignalingUrl(signalingUrl)}
            </ItemDescription>
            {sample && (
              <ItemDescription className="text-[11px]" data-testid="network-relay-sampled-at">
                {t(sample.stale ? "connectivity.probeStale" : "connectivity.probeSampledAt", {
                  time: format.dateTime(new Date(sample.at), { timeStyle: "medium" }),
                })}
              </ItemDescription>
            )}
          </ItemContent>
          <div className="flex items-center gap-2">
            {sample && (
              <Badge
                variant={sample.latencyMs === null ? "destructive" : "secondary"}
                className={cn(
                  sample.latencyMs !== null && "font-mono",
                  sample.stale && "opacity-50"
                )}
                data-testid={
                  sample.latencyMs === null ? "network-relay-failed" : "network-relay-rtt"
                }
              >
                {sample.latencyMs === null
                  ? t("connectivity.probeFailed")
                  : `${sample.latencyMs} ms`}
              </Badge>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 gap-1 px-2 text-xs"
              disabled={probing}
              onClick={() => void runRelayProbe()}
              data-testid="network-relay-probe-btn"
            >
              <ZapIcon className="size-3" aria-hidden />
              {probing ? t("connectivity.probeProbing") : t("connectivity.probeButton")}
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
