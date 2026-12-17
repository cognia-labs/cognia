"use client"

/**
 * Companion client for querying and controlling desktop provider diagnostics remotely.
 *
 * Caches status and history snapshots in localStorage for offline fallback and
 * wraps start/cancel mutations with interactive approval leases.
 */

import type {
  ProviderBalanceSnapshot,
  ProviderBalanceSource,
  ProviderDiagnosticCapability,
  ProviderDiagnosticJob,
  ProviderDiagnosticMode,
  ProviderDiagnosticSample,
} from "@cognia/provider-types"

import { transport } from "@/lib/tauri"
import { withInteractiveApproval } from "@/lib/tauri/interactive-approval"
import { loadCompanionConfig } from "@/lib/tauri/transport-companion"
import type { Transport } from "@/lib/tauri/transport-types"

const CACHE_PREFIX = "cognia:provider-diagnostics:v1"

/** Cached or live snapshot of desktop diagnostic jobs and balance sources returned to a paired device. */
export interface RemoteProviderDiagnosticsStatus {
  capturedAt: number
  desktopRevision: number
  stale: boolean
  jobs: ProviderDiagnosticJob[]
  balanceSnapshots: ProviderBalanceSnapshot[]
  balanceSources: ProviderBalanceSource[]
}

/** Cached or live snapshot of sanitized diagnostic samples returned to a paired device. */
export interface RemoteProviderDiagnosticsHistory {
  capturedAt: number
  desktopRevision: number
  stale: boolean
  samples: Array<Omit<ProviderDiagnosticSample, "endpoint">>
}

interface CacheStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

interface RemoteClientDependencies {
  transport?: Transport
  storage?: CacheStorage | null
  cacheScope?: string
}

/** Target selection sent by a paired device when starting a remote diagnostic job. */
export interface RemoteProviderDiagnosticSelection {
  providerId: string
  modelId?: string
  capability: ProviderDiagnosticCapability
}

function storageOrNull(storage?: CacheStorage | null): CacheStorage | null {
  if (storage !== undefined) return storage
  return typeof localStorage === "undefined" ? null : localStorage
}

function cacheScope(explicit?: string): string {
  if (explicit) return explicit
  const config = loadCompanionConfig()
  return config ? `${config.deviceId}:${config.serverFingerprint ?? config.baseUrl}` : "unpaired"
}

function cacheKey(
  kind: "status" | "history",
  providerId: string | undefined,
  explicitScope?: string
): string {
  return `${CACHE_PREFIX}:${encodeURIComponent(cacheScope(explicitScope))}:${kind}:${encodeURIComponent(providerId ?? "all")}`
}

function readCache<T extends { stale: boolean }>(
  storage: CacheStorage | null,
  key: string
): T | null {
  if (!storage) return null
  try {
    const value = JSON.parse(storage.getItem(key) ?? "null") as T | null
    return value ? { ...value, stale: true } : null
  } catch {
    return null
  }
}

function writeCache<T>(storage: CacheStorage | null, key: string, value: T): void {
  if (!storage) return
  try {
    storage.setItem(key, JSON.stringify(value))
  } catch {
    // A diagnostic cache is best-effort; quota and privacy-mode failures must
    // not turn a successful desktop response into an application error.
  }
}

/** Read the last cached remote diagnostics status for `providerId`, marked as stale. */
export function getCachedRemoteProviderDiagnosticsStatus(
  providerId?: string,
  dependencies: RemoteClientDependencies = {}
): RemoteProviderDiagnosticsStatus | null {
  return readCache(
    storageOrNull(dependencies.storage),
    cacheKey("status", providerId, dependencies.cacheScope)
  )
}

/** Read the last cached remote diagnostics sample history for `providerId`, marked as stale. */
export function getCachedRemoteProviderDiagnosticsHistory(
  providerId?: string,
  dependencies: RemoteClientDependencies = {}
): RemoteProviderDiagnosticsHistory | null {
  return readCache(
    storageOrNull(dependencies.storage),
    cacheKey("history", providerId, dependencies.cacheScope)
  )
}

/** Fetch live provider diagnostics status from the paired desktop host, falling back to cache on error. */
export async function fetchRemoteProviderDiagnosticsStatus(
  providerId?: string,
  dependencies: RemoteClientDependencies = {}
): Promise<RemoteProviderDiagnosticsStatus> {
  const storage = storageOrNull(dependencies.storage)
  const key = cacheKey("status", providerId, dependencies.cacheScope)
  try {
    const result = await (
      dependencies.transport ?? transport
    ).call<RemoteProviderDiagnosticsStatus>(
      "provider_diagnostics_status",
      providerId ? { providerId } : {}
    )
    const projection = { ...result, stale: false }
    writeCache(storage, key, projection)
    return projection
  } catch (error) {
    const cached = readCache<RemoteProviderDiagnosticsStatus>(storage, key)
    if (cached) return cached
    throw error
  }
}

/** Fetch live provider diagnostics sample history from the paired desktop host, falling back to cache on error. */
export async function fetchRemoteProviderDiagnosticsHistory(
  input: { providerId?: string; limit?: number } = {},
  dependencies: RemoteClientDependencies = {}
): Promise<RemoteProviderDiagnosticsHistory> {
  const storage = storageOrNull(dependencies.storage)
  const key = cacheKey("history", input.providerId, dependencies.cacheScope)
  try {
    const result = await (
      dependencies.transport ?? transport
    ).call<RemoteProviderDiagnosticsHistory>("provider_diagnostics_history", {
      ...(input.providerId ? { providerId: input.providerId } : {}),
      limit: Math.max(1, Math.min(200, Math.floor(input.limit ?? 200))),
    })
    const projection = { ...result, stale: false }
    writeCache(storage, key, projection)
    return projection
  } catch (error) {
    const cached = readCache<RemoteProviderDiagnosticsHistory>(storage, key)
    if (cached) return cached
    throw error
  }
}

/**
 * Start and cancel are `approval: "interactive"` on the Host, so a paired
 * client sends them with a lease minted from the gesture that sends them
 * (`withInteractiveApproval`); the Host refuses them without one.
 */
interface ApprovalDependencies {
  transport?: Transport
  approve?: (command: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
}

/** Request interactive approval and start a diagnostic job on the paired desktop host. */
export async function startRemoteProviderDiagnosticJob(
  input: {
    targets: RemoteProviderDiagnosticSelection[]
    mode: ProviderDiagnosticMode
    costConfirmed: boolean
    confirmedRequestLimit: number
    confirmedMaxEstimatedCostUsd: number
  },
  dependencies: ApprovalDependencies = {}
): Promise<{ accepted: true; jobId: string }> {
  const args = await (dependencies.approve ?? withInteractiveApproval)(
    "provider_diagnostics_start",
    input
  )
  return (dependencies.transport ?? transport).call("provider_diagnostics_start", args)
}

/** Request interactive approval and cancel a remote diagnostic job on the paired desktop host. */
export async function cancelRemoteProviderDiagnosticJob(
  jobId: string,
  dependencies: ApprovalDependencies = {}
): Promise<{ cancelled: boolean }> {
  const args = await (dependencies.approve ?? withInteractiveApproval)(
    "provider_diagnostics_cancel",
    { jobId }
  )
  return (dependencies.transport ?? transport).call("provider_diagnostics_cancel", args)
}
