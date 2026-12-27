/**
 * Mobile-side capability reporter (ADR-0060).
 *
 * Whenever the Host answers again, report this device's platform capability
 * manifest (`detectLocalCapabilities()`) to the paired desktop
 * via the `device_capabilities_report` RPC. The desktop persists it onto
 * the caller's `pairedDevices` row (the Rust layer injects the verified
 * `callerDeviceId` — nothing identity-shaped is sent from here).
 *
 * Reports dedupe on payload: the static per-platform baseline can only
 * change across app updates, so a report with an unchanged manifest is
 * skipped. Failures are logged and retried when the Host next answers — the report is a refreshable snapshot, not queued state
 * (deliberately NOT a `MOBILE_OUTBOUND_COMMANDS` member).
 */

import { detectLocalCapabilities } from "@/lib/platform/capabilities"
import { detectPlatform, type Platform } from "@/lib/platform/detect"
import { loggers } from "@cognia/logging"
import { onHostReachable, type PlaneHealthSource } from "./host-link"

const log = loggers.sync

export interface CapabilityReportDeps {
  call(name: string, args?: Record<string, unknown>): Promise<unknown>
  /**
   * This phone is listening for conversations handed to it. Said by whoever
   * runs the listening, so the Host never offers a target that is not there.
   */
  receivesHandoffs?: boolean
}

export interface CapabilityReporterDeps extends CapabilityReportDeps {
  /** The Host may be reached over the relay, where the event socket never opens. */
  planes: PlaneHealthSource
}

export function capabilitiesForCompanionReport(
  capabilities: readonly string[],
  platform: Platform,
  receivesHandoffs: boolean
): string[] {
  if (platform !== "mobile" || receivesHandoffs) return [...capabilities]
  return capabilities.filter((capability) => capability !== "thread-handoff-v1")
}

/** A report function that sends the manifest once and again only when it changed or failed. */
export function createCapabilityReport({
  call,
  receivesHandoffs = false,
}: CapabilityReportDeps): () => Promise<void> {
  let lastReported: string | null = null
  return async () => {
    const capabilities = capabilitiesForCompanionReport(
      detectLocalCapabilities(),
      detectPlatform(),
      receivesHandoffs
    )
    const payloadKey = capabilities.join(",")
    if (payloadKey === lastReported) return
    try {
      await call("device_capabilities_report", { capabilities })
      lastReported = payloadKey
    } catch (err) {
      // Best-effort. Never throws into the caller.
      log.warn("capability report failed; will retry when the Host next answers", {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

/**
 * Install the reporter. Reports immediately when the Host answers already, then
 * on every return. Returns a teardown function (boot-provider cleanup shape).
 */
export function installCapabilityReporter({ planes, ...deps }: CapabilityReporterDeps): () => void {
  const report = createCapabilityReport(deps)
  return onHostReachable(planes, () => void report())
}
