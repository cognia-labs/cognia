"use client"

/**
 * Who one hosted terminal is shared with, and the owner's way to change it
 * (ADR-0274). Making or extending a share hands out terminal access, so it
 * sits behind the biometric guard like the device-wide grant. Ending one
 * reduces access and applies at once.
 */

import { useCallback, useEffect, useEffectEvent, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useBiometricBlockReason } from "@/hooks/use-biometric-block-reason"
import { useBiometricGuard } from "@/hooks/use-biometric-guard"
import {
  listTerminalShares,
  revokeTerminalShare,
  setTerminalShare,
  shareExpiresAt,
  type TerminalSessionShare,
  type TerminalShareDuration,
  type TerminalShareMode,
} from "@/lib/terminal/collaboration/session-shares"

/** Reread at least this often; also keeps the wait inside what a timer can hold. */
const MAX_WAIT_MS = 60 * 60 * 1_000

const NO_SHARES: ReadonlyMap<string, TerminalSessionShare> = new Map()

export interface TerminalSessionShares {
  /** Device id to its live share; `undefined` until read. */
  shares: ReadonlyMap<string, TerminalSessionShare> | undefined
  share: (
    device: { deviceId: string; label: string },
    mode: TerminalShareMode,
    duration: TerminalShareDuration
  ) => Promise<void>
  stop: (device: { deviceId: string; label: string }) => Promise<void>
}

export function useTerminalSessionShares(
  sessionId: string,
  enabled: boolean
): TerminalSessionShares {
  const t = useTranslations("terminal.share.session")
  const guard = useBiometricGuard()
  const blockReason = useBiometricBlockReason()
  const [read, setRead] = useState<{
    sessionId: string
    shares: ReadonlyMap<string, TerminalSessionShare>
  }>()
  const [generation, setGeneration] = useState(0)
  const refresh = useCallback(() => setGeneration((value) => value + 1), [])

  const reportLoadFailure = useEffectEvent(() => toast.error(t("loadFailed")))

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    listTerminalShares(sessionId)
      .then((rows) => {
        if (cancelled) return
        setRead({ sessionId, shares: new Map(rows.map((row) => [row.deviceId, row])) })
        // Drop a share from the list when it ends, not at the next click.
        const next = Math.min(...rows.map((row) => row.expiresAt * 1000)) - Date.now()
        if (Number.isFinite(next)) {
          timer = setTimeout(refresh, Math.min(Math.max(1_000, next + 1_000), MAX_WAIT_MS))
        }
      })
      .catch(() => {
        if (cancelled) return
        setRead({ sessionId, shares: NO_SHARES })
        reportLoadFailure()
      })
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [enabled, generation, refresh, sessionId])

  const share = useCallback<TerminalSessionShares["share"]>(
    async ({ deviceId, label }, mode, duration) => {
      try {
        const result = await guard(
          {
            reason: t("confirmReason", { label }),
            title: t("confirmTitle"),
            description: mode === "view" ? t("confirmView") : t("confirmControl"),
          },
          () =>
            setTerminalShare({
              deviceId,
              sessionId,
              mode,
              expiresAt: shareExpiresAt(duration, Date.now()),
            })
        )
        if (result.kind === "blocked") {
          if (result.reason !== "cancelled")
            toast.error(t("blocked", { reason: blockReason(result.reason) }))
          return
        }
      } catch {
        toast.error(t("saveFailed"))
        return
      }
      refresh()
    },
    [blockReason, guard, refresh, sessionId, t]
  )

  const stop = useCallback<TerminalSessionShares["stop"]>(
    async ({ deviceId }) => {
      try {
        await revokeTerminalShare({ deviceId, sessionId })
      } catch {
        toast.error(t("stopFailed"))
        return
      }
      refresh()
    },
    [refresh, sessionId, t]
  )

  return { shares: read?.sessionId === sessionId ? read.shares : undefined, share, stop }
}
