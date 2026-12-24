"use client"

/**
 * Where a run's details are read from: this device's own database, or the
 * Host it is paired with. A paired device holds run summaries only, so every
 * hook that reads more asks the Host through `execution_run_detail`.
 */

import { useSyncExternalStore } from "react"
import { getCompanionConfigGeneration } from "@/lib/tauri/transport-companion"
import { useHostProfile } from "@/hooks/use-host-profile"
import { transport } from "@/lib/tauri"
import {
  getActiveRemoteTransport,
  subscribeActiveRemoteTransport,
} from "@/lib/tauri/transport-routing"
import type {
  ExecutionRunDetailRequest,
  ExecutionRunDetailResponse,
} from "@/lib/execution/run-detail-source"

type RemoteTarget = ReturnType<typeof getActiveRemoteTransport>

export interface RunHost {
  /** The details live on another machine. */
  remote: boolean
  /** The Host a desktop is attached to; `null` for a paired browser or phone. */
  target: RemoteTarget
  /** Raised by every pairing change, so an answer of the previous Host is not shown. */
  pairing: number
}

const serverTransport = () => null

function subscribePairing(listener: () => void) {
  window.addEventListener("cognia:companion-config-changed", listener)
  return () => window.removeEventListener("cognia:companion-config-changed", listener)
}

export function useRunHost(): RunHost {
  const profile = useHostProfile()
  const pairing = useSyncExternalStore(subscribePairing, getCompanionConfigGeneration, () => 0)
  const target = useSyncExternalStore(
    subscribeActiveRemoteTransport,
    getActiveRemoteTransport,
    serverTransport
  )
  return {
    remote: Boolean(target) || profile === "mobile-companion" || profile === "cloud-companion",
    target,
    pairing,
  }
}

export function readRunDetailFromHost(
  target: RemoteTarget,
  request: ExecutionRunDetailRequest
): Promise<ExecutionRunDetailResponse> {
  return (target ?? transport).call<ExecutionRunDetailResponse>("execution_run_detail", {
    ...request,
  })
}

/** Whether an answer that just arrived still belongs to the Host it was asked of. */
export function isCurrentPairing(pairing: number): boolean {
  return pairing === getCompanionConfigGeneration()
}
