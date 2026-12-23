"use client"

import { useTranslations } from "next-intl"
import { useCallback } from "react"

import { orgDesktopRefusal, type OrgDesktopState } from "@/lib/remote-host/org-desktops"

/** What a person needs to tell apart; the Host's ledger has finer steps. */
export type DesktopPhase = "starting" | "running" | "paused" | "ending" | "attention"

const PHASES: Record<OrgDesktopState, DesktopPhase> = {
  quoted: "starting",
  reserved: "starting",
  provisioning: "starting",
  verified: "starting",
  active: "running",
  paused: "paused",
  destroying: "ending",
  // Kept in the list until the Host confirmed that it is gone.
  settled: "ending",
  pending_reconcile: "attention",
  quarantined: "attention",
}

export function desktopPhase(state: OrgDesktopState): DesktopPhase {
  return PHASES[state]
}

/** Words for a Host refusal; one without words keeps its own text. */
export function useDesktopError(): (cause: unknown) => string {
  const t = useTranslations("devices.orgDesktops.errors")
  return useCallback(
    (cause) => {
      const refusal = orgDesktopRefusal(cause)
      if (refusal) return t(refusal)
      return t("unknown", { detail: cause instanceof Error ? cause.message : String(cause) })
    },
    [t]
  )
}
