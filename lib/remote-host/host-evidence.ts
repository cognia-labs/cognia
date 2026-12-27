/**
 * What this desktop knows about whether a paired host is there (ADR-0224).
 *
 * The device console and the ADR-0136 timing authority both ask it. They used
 * to answer from different fields: the console took `connectionState: "ready"`
 * for a live socket, although activation writes it once and nothing takes it
 * back, while the authority read timestamps only. One machine could show as
 * online on one page while the scheduler had taken its work back.
 *
 * Both now read the same evidence: the last time the host answered, the last
 * time it was asked and did not, and how long an answer is good for given how
 * often this host is asked.
 */

import { DEFAULT_LIVENESS_TTL_MS, type PlacementLiveness } from "@/lib/placement/liveness"

/** Inside `DEFAULT_LIVENESS_TTL_MS` (90 s), so a healthy host never lapses. */
export const HOST_LIVENESS_INTERVAL_MS = 60_000
/**
 * Cadence for hosts nothing here depends on minute by minute (5 min, longer than
 * `MANAGEMENT_CHANNEL_IDLE_MS`), so they let their relay management channel
 * idle-close instead of pinning relay rooms open around the clock.
 */
export const HOST_BACKGROUND_LIVENESS_INTERVAL_MS = 5 * 60_000
/** An answer outlives the wait for the next one by the same half everywhere. */
const HOST_BACKGROUND_LIVENESS_TTL_MS =
  HOST_BACKGROUND_LIVENESS_INTERVAL_MS * (DEFAULT_LIVENESS_TTL_MS / HOST_LIVENESS_INTERVAL_MS)

/** The fields of a `RemoteHost` that say whether it is there. */
export interface HostEvidenceInput {
  id: string
  alwaysOn?: boolean
  connectionState: string
  lastConnectedAt?: number
  featureManifestAt?: number
  capabilitiesAt?: number
  lastProbe?: { at: number; ok: boolean }
}

export interface HostEvidence extends PlacementLiveness {
  /**
   * Epoch ms the host was asked and did not answer, when that is newer than
   * its last answer. Absent, a silent host is one nobody has asked.
   */
  missedAt?: number
  /** Revoked or on another contract: it will not come back on its own. */
  refused: boolean
}

/** Whether a host is asked every minute rather than every five. */
export function isCloselyWatched(
  host: Pick<HostEvidenceInput, "id" | "alwaysOn">,
  activeHostId: string | null | undefined
): boolean {
  return host.alwaysOn === true || host.id === activeHostId
}

export function hostEvidence(
  host: HostEvidenceInput,
  activeHostId: string | null | undefined
): HostEvidence {
  const lastSeenAt = Math.max(
    host.lastConnectedAt ?? 0,
    host.featureManifestAt ?? 0,
    host.capabilitiesAt ?? 0
  )
  const probe = host.lastProbe
  const missedAt = probe && !probe.ok && probe.at >= lastSeenAt ? probe.at : undefined
  const refused = host.connectionState === "revoked" || host.connectionState === "versionMismatch"
  return {
    // Timestamps survive a relaunch; only an answer from this session says the
    // host is there now.
    online:
      !refused &&
      missedAt === undefined &&
      (host.connectionState === "ready" || probe?.ok === true),
    lastSeenAt,
    source: "manifest",
    ttlMs: isCloselyWatched(host, activeHostId)
      ? DEFAULT_LIVENESS_TTL_MS
      : HOST_BACKGROUND_LIVENESS_TTL_MS,
    ...(missedAt === undefined ? {} : { missedAt }),
    refused,
  }
}
