/**
 * Which machine and shell a capture ran on (ADR-0035, audit F04).
 *
 * Two captures are comparable only from the same environment, so the
 * identity must name the machine and shell and nothing that changes between
 * two runs on it. The digest used to hash the whole start snapshot: the
 * Host's used memory (one byte more made the same machine "different"), the
 * Renderer's navigation timings, diagnostics errors and the build. The build
 * is what a regression comparison varies on purpose, so it is a label shown
 * next to the capture, never part of the identity.
 */

import { detectOsFamily } from "@/lib/platform/os"
import type { PerfSourceDescriptor, SystemDetails } from "./backend/types"
import { sha256Hex } from "./digest"

/** What the Renderer reports about its device at capture start. */
export interface RendererEnvironmentSnapshot {
  platform: string | null
  hardwareConcurrency: number | null
  /** `navigator.deviceMemory` (GiB, rounded by the browser); Chromium only. */
  deviceMemoryGb: number | null
  userAgent: string | null
}

export type PerformanceEnvironmentIdentity =
  | {
      sourceKind: "host"
      runtimeKind: PerfSourceDescriptor["runtimeKind"]
      os: string
      osVersion: string | null
      arch: string
      family: string
      cpu: string | null
      cpuCount: number
      totalMemoryBytes: number
    }
  | {
      sourceKind: "renderer"
      runtimeKind: PerfSourceDescriptor["runtimeKind"]
      platform: string | null
      hardwareConcurrency: number | null
      deviceMemoryGb: number | null
    }

function isSystemDetails(value: unknown): value is SystemDetails {
  if (!value || typeof value !== "object") return false
  const details = value as Partial<SystemDetails>
  return (
    typeof details.os === "string" &&
    typeof details.arch === "string" &&
    typeof details.cpuCount === "number" &&
    typeof details.totalMemoryBytes === "number"
  )
}

function rendererSnapshot(value: unknown): Partial<RendererEnvironmentSnapshot> {
  return value && typeof value === "object" ? (value as Partial<RendererEnvironmentSnapshot>) : {}
}

/**
 * The stable identity of `source` running in `environment`, or `null` when
 * the environment is unknown (a host whose system details could not be read),
 * which makes the capture comparable with nothing.
 */
export function performanceEnvironmentIdentity(
  source: Pick<PerfSourceDescriptor, "kind" | "runtimeKind">,
  environment: unknown
): PerformanceEnvironmentIdentity | null {
  if (source.kind === "host") {
    if (!isSystemDetails(environment)) return null
    return {
      sourceKind: "host",
      runtimeKind: source.runtimeKind,
      os: environment.os,
      osVersion: environment.osVersion ?? null,
      arch: environment.arch,
      family: environment.family,
      cpu: environment.cpu ?? null,
      cpuCount: environment.cpuCount,
      totalMemoryBytes: environment.totalMemoryBytes,
    }
  }
  const snapshot = rendererSnapshot(environment)
  return {
    sourceKind: "renderer",
    runtimeKind: source.runtimeKind,
    platform: snapshot.platform ?? null,
    hardwareConcurrency: snapshot.hardwareConcurrency ?? null,
    deviceMemoryGb: snapshot.deviceMemoryGb ?? null,
  }
}

/** Digest of the identity, or `undefined` when the environment is unknown. */
export async function performanceEnvironmentDigest(
  source: Pick<PerfSourceDescriptor, "kind" | "runtimeKind">,
  environment: unknown
): Promise<string | undefined> {
  const identity = performanceEnvironmentIdentity(source, environment)
  return identity ? sha256Hex(JSON.stringify(identity)) : undefined
}

/**
 * The Renderer's device facts, read once at capture start.
 * Uses `detectOsFamily()` rather than the frozen `navigator.platform` string
 * so Apple Silicon Macs and iPads never collapse to `"MacIntel"` (S6).
 */
export function readRendererEnvironment(): RendererEnvironmentSnapshot {
  if (typeof navigator === "undefined") {
    return { platform: null, hardwareConcurrency: null, deviceMemoryGb: null, userAgent: null }
  }
  const deviceMemory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  const family = detectOsFamily()
  const platform = family !== "unknown" ? family : navigator.platform || null
  return {
    platform,
    hardwareConcurrency: navigator.hardwareConcurrency || null,
    deviceMemoryGb: typeof deviceMemory === "number" ? deviceMemory : null,
    userAgent: navigator.userAgent || null,
  }
}
