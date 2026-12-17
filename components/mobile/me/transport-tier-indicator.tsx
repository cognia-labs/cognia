"use client"

/**
 * Read-only row showing how the mobile client is currently reaching the
 * desktop. Subscribes to `CompanionTransport.onTierChange` so the value
 * stays live without polling. Hidden outside Capacitor — the web stub
 * doesn't have a meaningful tier. (ADR-0021 follow-up.)
 */

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { CircleIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { useCompanionRoute } from "@/hooks/companion/use-companion-route"
import { cn } from "@/lib/utils"
import { isCapacitor, transport } from "@/lib/tauri"
import { transportTierLabelKey, transportTierTone } from "@/lib/companion/transport-tier-visuals"
import type { TransportTier } from "@/lib/tauri/transport-companion"



export function TransportTierIndicator(): React.JSX.Element | null {
  const t = useTranslations("mobile.settingsPanel")
  const tt = useTranslations("mobile.transportTier")
  const [capacitor] = useState(() => isCapacitor())
  // Re-binds when pairing swaps the transport singleton in; a subscription
  // taken at mount kept showing the replaced instance's tier.
  const route = useCompanionRoute(capacitor)
  const tier: TransportTier | null = route.tier
  const directRoute =
    route.direct === "unreachable" || route.eventsDirect === "unreachable"
      ? "unreachable"
      : route.direct === "relay-only" || route.eventsDirect === "relay-only"
        ? "relay-only"
        : route.direct
  const [reconnecting, setReconnecting] = useState(false)

  const onReconnect = useCallback(() => {
    const candidate = transport as unknown as {
      reconnectRtc?: () => "ok" | "no-tier" | "throttled"
    }
    if (typeof candidate.reconnectRtc !== "function") return
    setReconnecting(true)
    try {
      const result = candidate.reconnectRtc()
      if (result === "ok") {
        toast.success(t("reconnectSuccess"))
      } else if (result === "throttled") {
        toast.warning(t("reconnectThrottled"))
      } else {
        toast.warning(t("reconnectInactive"))
      }
    } catch (err) {
      toast.error(
        t("reconnectFailed", {
          reason: err instanceof Error ? err.message : String(err),
        })
      )
    } finally {
      setTimeout(() => setReconnecting(false), 800)
    }
  }, [t])

  if (tier === null) return null

  const key = transportTierLabelKey(tier)
  const canReconnect = tier === "rtc-direct" || tier === "rtc-relay"

  return (
    <section
      className="flex flex-col gap-1 rounded border bg-card px-3 py-2 text-xs"
      data-testid="mobile-transport-tier"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{t("transportTier")}</span>
        <span className="flex items-center gap-1.5">
          <CircleIcon aria-hidden="true" className={cn("size-2 shrink-0", transportTierTone(tier).dot)} />
          <span className="text-xs">{tt(key)}</span>
        </span>
      </div>
      <p className="text-[11px] text-muted-foreground">{tt(`${key}Description`)}</p>
      {directRoute === "unreachable" ? (
        <p
          role="alert"
          className="text-[11px] text-destructive"
          data-testid="mobile-transport-direct-notice"
        >
          {tt("directPinUnavailable")}
        </p>
      ) : directRoute === "relay-only" && tier !== "rtc-direct" ? (
        <p
          className="text-[11px] text-muted-foreground"
          data-testid="mobile-transport-direct-notice"
        >
          {tt("directRelayOnly")}
        </p>
      ) : null}
      {canReconnect ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="self-end h-7 px-2 text-[11px]"
          disabled={reconnecting}
          onClick={onReconnect}
          data-testid="mobile-transport-tier-reconnect"
        >
          <RefreshCwIcon
            aria-hidden="true"
            className={cn("size-3 mr-1", reconnecting && "animate-spin")}
          />
          {t("reconnectButton")}
        </Button>
      ) : null}
    </section>
  )
}
