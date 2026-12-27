"use client"

/**
 * Liveness of the configured execution authority.
 *
 * Kept in its own module so `authority.ts` stays a pure decision function that
 * a test can drive with a literal, and so the only thing importing the
 * remote-host store is the seam that genuinely needs it.
 */

import { hostEvidence, type HostEvidence } from "@/lib/remote-host/host-evidence"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

/**
 * `null` when the host is not registered here at all — which is a different
 * answer from "registered and stale", and the caller treats it differently.
 */
export function authorityHostLiveness(hostId: string): HostEvidence | null {
  const { hosts, activeHostId } = useRemoteHostStore.getState()
  const host = hosts.find((candidate) => candidate.id === hostId)
  return host ? hostEvidence(host, activeHostId) : null
}
