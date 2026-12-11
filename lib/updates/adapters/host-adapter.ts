"use client"

/**
 * Always-on host updates (ADR-0224 A10).
 *
 * A host is not installed by this app: it checks the signed catalog itself,
 * waits until it is idle, swaps its server and brain and proves the new
 * version or rolls back. So this adapter only asks each paired always-on host
 * what it has found, one row per host, and its action asks the host to update
 * now. The row then rests in `awaiting-host` until the host reports back on
 * a later check.
 */

import type { UpdateCandidate, UpdateChannel, UpdateCriticality } from "@cognia/agent-config-types"

import {
  HostUpdateUnsupportedError,
  HostUpdateVersionCheckUnsupportedError,
  isHostUpdateInFlight,
  type HostUpdateStatus,
} from "@/lib/remote-host/host-update"

import type {
  AssetCheckFailure,
  UpdateAdapter,
  UpdateApplyContext,
  UpdateApplyResult,
  UpdateCheckContext,
  UpdateCheckResult,
} from "../adapter"

export interface PairedHostRef {
  id: string
  label: string
}

export interface HostAdapterDeps {
  /** Paired always-on hosts. */
  listHosts: () => PairedHostRef[]
  readStatus: (hostId: string) => Promise<HostUpdateStatus>
  install: (
    hostId: string,
    options?: {
      expectedVersion?: string
      expectedArtifact?: string
      allowUnverifiedFallback?: boolean
    }
  ) => Promise<HostUpdateStatus>
}

const CRITICALITIES: readonly UpdateCriticality[] = ["routine", "recommended", "critical"]

function criticalityOf(raw: string): UpdateCriticality {
  return (CRITICALITIES as readonly string[]).includes(raw) ? (raw as UpdateCriticality) : "routine"
}

function channelOf(raw: string, fallback: UpdateChannel): UpdateChannel {
  return raw === "stable" || raw === "beta" ? raw : fallback
}

/** The host's own finding as an Update Center candidate, if it can act on it. */
export function hostCandidate(
  host: PairedHostRef,
  status: HostUpdateStatus,
  fallbackChannel: UpdateChannel
): UpdateCandidate | null {
  // A host that cannot install updates itself says why in its own panel.
  if (!status.available || status.install === "unmanaged") return null
  return {
    assetId: host.id,
    kind: "host-server",
    executor: "cognia-host",
    displayName: host.label,
    currentVersion: status.currentVersion,
    targetVersion: status.available.version,
    channel: channelOf(status.channel, fallbackChannel),
    criticality: criticalityOf(status.available.criticality),
    releaseNotes: status.available.releaseNotes,
    releasedAt: status.available.releasedAt,
    source: "catalog",
    // The host verified the signed catalog before it reported this.
    provenance: "verified",
  }
}

export function createHostAdapter(deps: HostAdapterDeps): UpdateAdapter {
  // Remember the artifact identity seen during check so apply pins both version and artifact (HU-04).
  const checkedArtifacts = new Map<string, string>()
  const artifactKey = (hostId: string, version: string) => JSON.stringify([hostId, version])
  return {
    kind: "host-server",
    executor: "cognia-host",
    usesCatalog: false,
    isSupported: () => deps.listHosts().length > 0,

    async checkDetailed(context: UpdateCheckContext): Promise<UpdateCheckResult> {
      const hosts = deps.listHosts()
      const answers = await Promise.allSettled(
        hosts.map(async (host) => ({ host, status: await deps.readStatus(host.id) }))
      )
      const candidates: UpdateCandidate[] = []
      const failedAssets: AssetCheckFailure[] = []
      for (const [index, answer] of answers.entries()) {
        const host = hosts[index]!
        if (answer.status === "fulfilled") {
          const candidate = hostCandidate(answer.value.host, answer.value.status, context.channel)
          if (candidate) {
            const artifactId = answer.value.status.available?.artifactId
            if (artifactId) {
              checkedArtifacts.set(
                artifactKey(candidate.assetId, candidate.targetVersion),
                artifactId
              )
            }
            candidates.push(candidate)
          }
          continue
        }
        const failure =
          answer.reason instanceof HostUpdateUnsupportedError
            ? { kind: "unsupported" as const, code: "host_update_unsupported" }
            : {
                kind: "network" as const,
                code: "host_unreachable",
                recoveryActionKey: "retry" as const,
              }
        failedAssets.push({ assetId: host.id, displayName: host.label, failure })
      }
      return { candidates, failedAssets }
    },

    async check(context: UpdateCheckContext): Promise<UpdateCandidate[]> {
      return (await this.checkDetailed!(context)).candidates
    },

    async reconcileInterrupted(snapshot) {
      try {
        const status = await deps.readStatus(snapshot.assetId)
        if (
          snapshot.targetVersion &&
          status.currentVersion === snapshot.targetVersion &&
          status.phase !== "trial" &&
          status.phase !== "rolling-back"
        ) {
          return { state: "verified" }
        }
        if (status.installRequested || isHostUpdateInFlight(status)) {
          return { state: "awaiting-host" }
        }
        return {
          state: "failed",
          failure: {
            kind: "unknown",
            code: "install_interrupted",
            recoveryActionKey: "retryInstall",
          },
        }
      } catch (error) {
        if (error instanceof HostUpdateUnsupportedError) {
          return {
            state: "failed",
            failure: { kind: "unsupported", code: "host_update_unsupported" },
          }
        }
        return {
          state: "failed",
          failure: { kind: "network", code: "host_unreachable", recoveryActionKey: "retry" },
        }
      }
    },

    async apply(
      candidate: UpdateCandidate,
      context: UpdateApplyContext
    ): Promise<UpdateApplyResult> {
      try {
        const expectedArtifact = checkedArtifacts.get(
          artifactKey(candidate.assetId, candidate.targetVersion)
        )
        await deps.install(candidate.assetId, {
          expectedVersion: candidate.targetVersion,
          ...(expectedArtifact ? { expectedArtifact } : {}),
          ...(context.allowUnverifiedHostVersion ? { allowUnverifiedFallback: true } : {}),
        })
        return { state: "awaiting-host" }
      } catch (error) {
        if (error instanceof HostUpdateUnsupportedError) {
          return {
            state: "failed",
            failure: { kind: "unsupported", code: "host_update_unsupported" },
          }
        }
        if (error instanceof HostUpdateVersionCheckUnsupportedError) {
          return {
            state: "failed",
            failure: {
              kind: "unsupported",
              code: "host_update_version_check_unsupported",
              recoveryActionKey: "retry",
            },
          }
        }
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes("candidate_changed")) {
          return {
            state: "failed",
            failure: { kind: "unknown", code: "candidate_changed", recoveryActionKey: "retry" },
          }
        }
        return {
          state: "failed",
          failure: { kind: "unknown", code: "host_update_refused", recoveryActionKey: "retry" },
        }
      }
    },
  }
}
