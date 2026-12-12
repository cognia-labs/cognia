"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import {
  agentInvoke,
  runsExternalAgentProcessesLocally,
} from "@/lib/ai/agent/external/agent-transport"
import {
  buildDshChannelManifest,
  doctorDshRuntime,
  type DshDoctorReport,
  type DshRecoveryInfo,
} from "@cognia/agent-dsh/install"
import type { DshProfileId } from "@cognia/agent-dsh/channel"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"

/**
 * Lifecycle for the Cognia-managed DeepSeek Harness runtime.
 *
 * One flow on every host. Desktop (Rust) and CLI/headless (Node) expose the
 * same four commands, and both return *facts* rather than a verdict — the
 * verdict is rendered here by the shared {@link doctorDshRuntime}, so the two
 * hosts cannot disagree about what "healthy" means.
 *
 * Install is two-phase for the same reason: the host stages and reports
 * digests, this hook builds the channel manifest (the profile and capability
 * vocabulary lives in TypeScript), and the host writes it and swaps the tree in.
 * Until finalize succeeds the previously certified runtime is still live.
 */

/** Catalog id for the managed DeepSeek Harness runtime. */
const DSH_RUNTIME_ID = "deepseek-harness"

/** Facts a host gathers from disk. Mirrored by `DshRuntimeFacts` in Rust. */
interface DshHostFacts {
  manifestJson: string | null
  lockfileDigest: string
  compositionDigest: string
  nodeVersion: string
  platform: string
  strayPatchPaths: string[]
  hasNativeToolchain: boolean
  dependenciesReady?: boolean
  dependenciesDetail?: string
  hasSessionsData?: boolean
  hasDshHomeData?: boolean
  recovery?: DshRecoveryInfo
}

interface DshInstallDigests {
  installId: string
  lockfileDigest: string
  compositionDigest: string
  dependenciesReady?: boolean
  startupCheckPassed?: boolean
}

export interface DshRemoveOptions {
  /** Explicitly delete `sessions/` and `dsh-home/`. Defaults to `false` (preserve local data). */
  purgeData?: boolean
}

export type DshRecoveryTarget = "previous" | "live"

export interface UseDshRuntimeResult {
  /** False in hosts with no subprocess (web, Capacitor). */
  supported: boolean
  /** Undefined until the first check completes. */
  report?: DshDoctorReport
  busy: boolean
  error?: string
  /** Unknown until a doctor report confirms whether a manifest exists. */
  installed: boolean | undefined
  /** True when native `sessions/` or `dsh-home/` data is present on disk. */
  hasDurableData: boolean
  /** Number of locally configured external agents referencing DeepSeek Harness. */
  referencingAgentCount: number
  /** Read-only recovery/rollback slot inspection when reported by the host. */
  recovery?: DshRecoveryInfo
  refresh: () => Promise<void>
  install: () => Promise<void>
  remove: (options?: DshRemoveOptions) => Promise<void>
  recover: (target: DshRecoveryTarget) => Promise<void>
}

/**
 * A runtime is "installed" when doctor had a manifest to judge.
 *
 * `channel-malformed` is what doctor returns when nothing is installed at all,
 * so its absence means a runtime exists even if otherwise unhealthy — which is
 * what decides whether the UI offers Install or Reinstall.
 */
function isInstalled(report: DshDoctorReport | undefined): boolean | undefined {
  if (!report) return undefined
  return !report.findings.some((finding) => finding.code === "channel-malformed")
}

/** Turn host facts into a verdict using the shared policy. */
function verdictFrom(facts: DshHostFacts, profileId: DshProfileId): DshDoctorReport {
  let manifest: unknown = null
  if (facts.manifestJson) {
    try {
      manifest = JSON.parse(facts.manifestJson)
    } catch {
      // Leave it null; the schema check reports `channel-malformed`.
      manifest = null
    }
  }
  return doctorDshRuntime(manifest, facts, profileId)
}

export function useDshRuntime(profileId: DshProfileId): UseDshRuntimeResult {
  // `dsh_runtime_facts` and its install/remove siblings are local-only
  // commands, so a paired browser cannot answer them however capable its Host
  // is. Gating on the wider predicate offered this card's Install button to a
  // tab that could only ever get a transport-forbidden error back.
  const supported = runsExternalAgentProcessesLocally()
  const referencingAgentCount = useExternalAgentStore(
    (state) =>
      Object.values(state.agents).filter(
        (agent) => typeof agent.metadata?.dshProfileId === "string"
      ).length
  )
  const [result, setResult] = useState<{
    profileId: DshProfileId
    report?: DshDoctorReport
    facts?: DshHostFacts
    error?: string
  }>()
  const [actionBusy, setActionBusy] = useState(false)
  const activeProfileRef = useRef<DshProfileId>(profileId)
  activeProfileRef.current = profileId
  const checkRequestIdRef = useRef(0)
  const actionRequestIdRef = useRef(0)
  const current = result?.profileId === profileId ? result : undefined
  const report = current?.report
  const error = current?.error
  const hasDurableData = Boolean(current?.facts?.hasSessionsData || current?.facts?.hasDshHomeData)
  const recovery = current?.facts?.recovery
  const busy = supported && (actionBusy || !current)

  const run = useCallback(
    async (action: () => Promise<void>) => {
      const expectedProfile = profileId
      const actionId = ++actionRequestIdRef.current
      setActionBusy(true)
      setResult((previous) =>
        previous?.profileId === expectedProfile ? { ...previous, error: undefined } : previous
      )
      try {
        await action()
      } catch (cause) {
        if (activeProfileRef.current !== expectedProfile || actionRequestIdRef.current !== actionId)
          return
        setResult((previous) => ({
          profileId: expectedProfile,
          report: previous?.profileId === expectedProfile ? previous.report : undefined,
          facts: previous?.profileId === expectedProfile ? previous.facts : undefined,
          error: cause instanceof Error ? cause.message : String(cause),
        }))
      } finally {
        if (actionRequestIdRef.current === actionId) {
          setActionBusy(false)
        }
      }
    },
    [profileId]
  )

  const check = useCallback(async () => {
    const expectedProfile = profileId
    const reqId = ++checkRequestIdRef.current
    const facts = await agentInvoke<DshHostFacts>("dsh_runtime_facts", {})
    if (activeProfileRef.current !== expectedProfile || checkRequestIdRef.current !== reqId) return
    const nextReport = verdictFrom(facts, expectedProfile)
    setResult({ profileId: expectedProfile, report: nextReport, facts })
  }, [profileId])

  const refresh = useCallback(async () => {
    if (!supported) return
    await run(check)
  }, [supported, run, check])

  const install = useCallback(async () => {
    if (!supported) return
    await run(async () => {
      // Validate host prerequisites (Node major, platform, native toolchain)
      // BEFORE calling `dsh_runtime_install` so incompatible hosts fail fast
      // without downloading node_modules or stranding a staging tree (A04).
      const preFacts = current?.facts ?? (await agentInvoke<DshHostFacts>("dsh_runtime_facts", {}))
      const baseline = buildDshChannelManifest({
        lockfileDigest: "0".repeat(64),
        compositionDigest: "0".repeat(64),
      })
      const hostPreflight = doctorDshRuntime(
        baseline,
        {
          lockfileDigest: baseline.lockfileDigest,
          compositionDigest: baseline.compositionDigest,
          nodeVersion: preFacts.nodeVersion,
          platform: preFacts.platform,
          strayPatchPaths: [],
          hasNativeToolchain: preFacts.hasNativeToolchain,
          dependenciesReady: true,
          startupCheckPassed: true,
        },
        profileId
      )
      if (!hostPreflight.healthy) {
        throw new Error(
          `Host prerequisites not met for DeepSeek Harness (${hostPreflight.findings.map((finding) => finding.code).join(", ")}); the previous runtime was left in place.`
        )
      }

      const digests = await agentInvoke<DshInstallDigests>("dsh_runtime_install", {})
      if (typeof digests.installId !== "string" || !digests.installId.trim()) {
        throw new Error(
          "DeepSeek Harness host did not return an installation identity; update the host"
        )
      }
      if (digests.dependenciesReady === false || digests.startupCheckPassed === false) {
        throw new Error(
          "Staged DeepSeek Harness runtime failed usability verification; the previous runtime was left in place."
        )
      }
      const manifest = buildDshChannelManifest(digests)
      await agentInvoke("dsh_runtime_finalize", {
        installId: digests.installId,
        manifestJson: JSON.stringify(manifest, null, 2),
      })
      // Re-read rather than assuming success implies health: the install may
      // have succeeded while on-disk state still has findings.
      await check()
    })
  }, [supported, run, check, current?.facts, profileId])

  const remove = useCallback(
    async (options?: DshRemoveOptions) => {
      if (!supported) return
      await run(async () => {
        // The host refuses to remove a runtime that still has live sessions, but
        // the count has to be real for that guard to mean anything: this call
        // passed a literal 0, so `remove_runtime`'s check could never fire and a
        // running agent's tree could be swapped out from under it.
        const { getExternalAgentLifecycleService } =
          await import("@/lib/ai/agent/external/lifecycle/service")
        const service = await getExternalAgentLifecycleService()
        const activeSessionCount = service.activeSessionsForRuntime(DSH_RUNTIME_ID)

        await agentInvoke("dsh_runtime_remove", {
          activeSessionCount,
          preserveData: !options?.purgeData,
        })
        await check()
      })
    },
    [supported, run, check]
  )

  const recover = useCallback(
    async (target: DshRecoveryTarget) => {
      if (!supported) return
      await run(async () => {
        const { getExternalAgentLifecycleService } =
          await import("@/lib/ai/agent/external/lifecycle/service")
        const service = await getExternalAgentLifecycleService()
        const activeSessionCount = service.activeSessionsForRuntime(DSH_RUNTIME_ID)
        await agentInvoke("dsh_runtime_finalize", {
          recoveryTarget: target,
          activeSessionCount,
        })
        await check()
      })
    },
    [supported, run, check]
  )

  useEffect(() => {
    if (!supported) return
    // Deferred into an async IIFE with a mounted guard rather than calling
    // `refresh()` directly: `react-hooks/set-state-in-effect` is enabled for
    // `hooks/**`, and the guard also stops a slow check from writing state
    // after the settings pane has closed.
    let active = true
    const expectedProfile = profileId
    const reqId = ++checkRequestIdRef.current
    void (async () => {
      let next: DshDoctorReport | undefined
      let nextFacts: DshHostFacts | undefined
      let failure: string | undefined
      try {
        const facts = await agentInvoke<DshHostFacts>("dsh_runtime_facts", {})
        nextFacts = facts
        next = verdictFrom(facts, expectedProfile)
      } catch (cause) {
        failure = cause instanceof Error ? cause.message : String(cause)
      }
      if (
        !active ||
        activeProfileRef.current !== expectedProfile ||
        checkRequestIdRef.current !== reqId
      ) {
        return
      }
      setResult({ profileId: expectedProfile, report: next, facts: nextFacts, error: failure })
    })()
    return () => {
      active = false
    }
  }, [supported, profileId])

  return {
    supported,
    report,
    busy,
    error,
    installed: isInstalled(report),
    hasDurableData,
    referencingAgentCount,
    recovery,
    refresh,
    install,
    remove,
    recover,
  }
}
