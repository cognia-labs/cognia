/**
 * An always-on host's own updates, from a device that manages it (ADR-0224
 * A10).
 *
 * The host checks the signed catalog itself, waits until nothing would be cut
 * off, swaps its server and brain together and proves the new version or
 * rolls back. This device reads that state, changes the channel and
 * auto-update, and asks for an update now. Every call goes over the host's
 * management channel and works across a contract mismatch
 * (`VERSION_INDEPENDENT_COMMANDS`), because that is when it is needed.
 */

import {
  withManagementChannel,
  type ManagementChannelDeps,
} from "@/lib/remote-host/management-channel"

export type HostUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "waiting-for-idle"
  | "downloading"
  | "installing"
  | "restarting"
  | "trial"
  | "rolling-back"

export type HostUpdateUnmanagedReason =
  "desktop-app" | "not-installed" | "not-a-service" | "no-deploy-agent"

export type HostUpdateChannel = "stable" | "beta"

/** What keeps the host from updating right now, by source. */
export interface HostUpdateIdleReport {
  /** null while a connected brain has not reported recently. */
  activeRuns?: number | null
  jobs: number
  workerSlots: number
  mutations: number
  adminLeases: number
  /**
   * No brain is connected. Nothing runs, but there is nothing to prove a new
   * version against either: only the owner's own request installs (and its
   * trial exempts no runtime failure); automatic updates wait.
   */
  brainUnavailable?: boolean
}

export interface HostUpdateOutcome {
  attemptId: string
  from: string
  to: string
  /**
   * `rollback-failed`: going back to the old version could not be done or
   * proved; the host keeps retrying it, and what runs is not known to be the
   * old build.
   */
  result: "installed" | "rolled-back" | "rollback-failed"
  reason?: string
  atMs: number
}

/**
 * The release-time vulnerability admission the signer recorded for an image
 * release (ADR-0265 §3). The host never scans; it shows what was signed.
 */
export interface HostUpdateVulnerabilityScan {
  /** RFC 3339. */
  scannedAt: string
  /** The scanner and its version (`grype 0.87.0`). */
  scanner: string
  /** The lowest severity that keeps a release from being published. */
  failOn: "critical" | "high" | "medium" | "low"
  /** Distinct vulnerabilities per severity, waived ones included. */
  findings: { critical: number; high: number; medium: number; low: number; unknown: number }
  /** The vulnerabilities at or above `failOn` the release accepted. */
  waivers: { id: string; reason: string; expires: string }[]
}

/**
 * A refusal this device explains in its own words: the release image's build
 * provenance is not attached, or does not name the release workflow and the
 * release's commit (ADR-0265 §2).
 */
export type HostUpdateErrorCode = "provenance_missing" | "provenance_mismatch"

/** `host_update_status`, as `crates/cognia-companion/src/host_update` sends it. */
export interface HostUpdateStatus {
  install: "native" | "compose" | "unmanaged"
  unmanagedReason?: HostUpdateUnmanagedReason
  currentVersion: string
  target?: string
  channel: HostUpdateChannel
  autoUpdate: boolean
  channelSetBy?: string
  phase: HostUpdatePhase
  available?: {
    version: string
    criticality: string
    releasedAt?: string
    releaseNotes?: string
    artifactId?: string
    vulnerabilityScan?: HostUpdateVulnerabilityScan
  }
  installRequested: boolean
  waitingFor?: HostUpdateIdleReport
  lastCheckedAt?: number
  lastError?: string
  /** Set when `lastError` is a refusal with a stable code. */
  lastErrorCode?: HostUpdateErrorCode
  lastOutcome?: HostUpdateOutcome
  trial?: { from: string; to: string; deadlineMs: number }
}

export interface HostUpdateDeps {
  channel?: ManagementChannelDeps
}

/**
 * The host predates self-update: it answers the command with
 * `unknown_command`. It has to be updated by hand once.
 */
export class HostUpdateUnsupportedError extends Error {
  constructor() {
    super("this host predates self-update; update it by hand once")
    this.name = "HostUpdateUnsupportedError"
  }
}

function isUnknownCommand(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === "unknown_command"
}

async function call(
  hostId: string,
  name: string,
  args: Record<string, unknown>,
  deps: HostUpdateDeps
): Promise<HostUpdateStatus> {
  try {
    return await withManagementChannel(
      hostId,
      (lease) => lease.transport.call<HostUpdateStatus>(name, args),
      deps.channel
    )
  } catch (error) {
    if (isUnknownCommand(error)) throw new HostUpdateUnsupportedError()
    throw error
  }
}

export function readHostUpdateStatus(hostId: string, deps: HostUpdateDeps = {}) {
  return call(hostId, "host_update_status", {}, deps)
}

/** Ask the host to look at the catalog now. */
export function refreshHostUpdate(hostId: string, deps: HostUpdateDeps = {}) {
  return call(hostId, "host_update_refresh", {}, deps)
}

export function configureHostUpdate(
  hostId: string,
  patch: { channel?: HostUpdateChannel; autoUpdate?: boolean },
  deps: HostUpdateDeps = {}
) {
  return call(hostId, "host_update_configure", patch, deps)
}

/**
 * The host supports self-update, but predates version-checked installation
 * (`host_update_install_checked`). Callers must not silently fall back to an
 * unverified install without explicit user confirmation (HU-04).
 */
export class HostUpdateVersionCheckUnsupportedError extends Error {
  readonly code = "host_update_version_check_unsupported"

  constructor() {
    super("this host cannot verify the confirmed update version before installing")
    this.name = "HostUpdateVersionCheckUnsupportedError"
  }
}

/** Install a specific user-confirmed version (and optional artifact digest) once idle (HU-04). */
export async function installHostUpdateVersion(
  hostId: string,
  expectedVersion: string,
  options: { expectedArtifact?: string } = {},
  deps: HostUpdateDeps = {}
): Promise<HostUpdateStatus> {
  try {
    return await call(
      hostId,
      "host_update_install_checked",
      {
        expectedVersion,
        ...(options.expectedArtifact ? { expectedArtifact: options.expectedArtifact } : {}),
      },
      deps
    )
  } catch (error) {
    if (error instanceof HostUpdateUnsupportedError) {
      throw new HostUpdateVersionCheckUnsupportedError()
    }
    throw error
  }
}

/** Install the available release as soon as the host is idle (legacy compatibility). */
export function installHostUpdate(hostId: string, deps: HostUpdateDeps = {}) {
  return call(hostId, "host_update_install", {}, deps)
}

/** Phases in which the host is moving and worth watching closely. */
export function isHostUpdateInFlight(status: HostUpdateStatus): boolean {
  return (
    status.phase === "checking" ||
    status.phase === "waiting-for-idle" ||
    status.phase === "downloading" ||
    status.phase === "installing" ||
    status.phase === "restarting" ||
    status.phase === "trial" ||
    status.phase === "rolling-back"
  )
}

/** Whether "update now" can do anything on this host. */
export function canInstallHostUpdate(status: HostUpdateStatus): boolean {
  return (
    status.install !== "unmanaged" &&
    status.available !== undefined &&
    !status.installRequested &&
    !isHostUpdateInFlight(status)
  )
}
