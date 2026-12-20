"use client"

/**
 * Compact cross-shell network quality chip for Web and Capacitor Mobile (N8).
 *
 * `StatusBarNetwork` is desktop-only (it reads native Rust interface counters).
 * This lightweight companion surfaces live connectivity, connection type,
 * metered/save-data hints, and optional RTT on non-desktop shells using
 * `useNetworkSnapshot()`.
 */

import { useTranslations } from "next-intl"
import { WifiIcon, WifiOffIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { useNetworkSnapshot } from "@/hooks/use-network-snapshot"
import { cn } from "@/lib/utils"

export interface NetworkQualityChipProps {
  /** Optional latest round-trip measurement in milliseconds. */
  rttMs?: number | null
  /** Optional latest probe outcome to refine 3-state reachability. */
  probeOk?: boolean | null
  className?: string
}

export function NetworkQualityChip({ rttMs, probeOk, className }: NetworkQualityChipProps = {}) {
  const t = useTranslations("mobile.network")
  const { snapshot } = useNetworkSnapshot({ probeOk })
  const online = snapshot.connected
  const typeLabel = t(`connectionType.${snapshot.connectionType}`)

  return (
    <Badge
      variant={online ? "secondary" : "destructive"}
      className={cn("inline-flex items-center gap-1.5 font-normal", className)}
      data-testid="network-quality-chip"
      data-reachability={snapshot.reachability}
    >
      {online ? (
        <WifiIcon className="size-3 shrink-0" aria-hidden />
      ) : (
        <WifiOffIcon className="size-3 shrink-0" aria-hidden />
      )}
      <span>{online ? typeLabel : t("connectivity.offline")}</span>
      {online && snapshot.metered && (
        <span className="text-[10px] opacity-80">· {t("connectivity.metered")}</span>
      )}
      {online && typeof rttMs === "number" && Number.isFinite(rttMs) && (
        <span className="font-mono text-[10px] tabular-nums">· {Math.round(rttMs)} ms</span>
      )}
    </Badge>
  )
}
