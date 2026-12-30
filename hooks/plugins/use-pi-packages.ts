"use client"

/**
 * State for the Agent Packages section (ADR-0119).
 *
 * Keeps the two scopes separate all the way to the UI. There is deliberately no
 * `packages` field that flattens them: Pi resolves the two lists with a rule
 * (`resolvePiPackages`) that the UI has to show, not hide — a project entry can
 * either replace a user entry or layer over it, and a single merged array
 * cannot express the difference.
 */

import { useCallback, useEffect, useMemo, useState } from "react"

import { computePiContextBudget, type PiContextBudget } from "@/lib/pi-packages/budget"
import { detectPiOverlaps, piDiscouragedPackages } from "@/lib/pi-packages/conflicts"
import {
  invalidatePiCliCache,
  loadPiPackages,
  runPiMutation,
  setPiPackageEnabled,
  type PiMutationOutcome,
  type PiPackagesSnapshot,
} from "@/lib/pi-packages/host"
import type { PiMutationRequest } from "@/lib/pi-packages/mutate"
import { resolvePiPackages, type ResolvedPiPackage } from "@/lib/pi-packages/resolve"
import { projectSettingsPath } from "@/lib/pi-packages/settings-io"
import { isPiPackageAutoloaded, type PiPackageScope } from "@/lib/pi-packages/types"

import { useWorkspaceRoot } from "./use-workspace-root"

export interface UsePiPackagesResult {
  loading: boolean
  snapshot: PiPackagesSnapshot | null
  /** Both scopes merged by Pi's own rule, project entries first. */
  resolved: ResolvedPiPackage[]
  budget: PiContextBudget
  overlaps: ReturnType<typeof detectPiOverlaps>
  discouraged: ReturnType<typeof piDiscouragedPackages>
  /** True when Pi's user settings file is absent — Pi is likely not installed. */
  piMissing: boolean
  /** Warnings from parsing either file (unknown fields, malformed entries). */
  warnings: string[]
  /** Absolute path a project-scope write would touch, for the confirm dialog. */
  projectPath: string | null
  /** Non-default `$PI_CODING_AGENT_DIR` passed via `--agent-dir` when relocated. */
  relocatedAgentDir?: string
  /**
   * Schedule a re-read. Returns as soon as the refetch is queued, not when it
   * lands — `loading` goes true immediately and false when the new snapshot
   * arrives, so that flag is what a caller should render against.
   */
  reload: () => Promise<void>
  mutate: (request: PiMutationRequest, options?: { reload: boolean }) => Promise<PiMutationOutcome>
  setEnabled: (
    spec: string,
    scope: PiPackageScope,
    enabled: boolean
  ) => Promise<{ ok: boolean; error?: string }>
}

export function usePiPackages(): UsePiPackagesResult {
  const cwd = useWorkspaceRoot()

  // Each read owns its snapshot. Returning to the same folder after a switch
  // starts a fresh read even if the intervening workspace never finished.
  const [read, setRead] = useState<{
    cwd: string | null
    snapshot?: PiPackagesSnapshot | null
  }>({ cwd })
  if (read.cwd !== cwd) setRead({ cwd })
  const loading = read.snapshot === undefined
  const snapshot = read.snapshot ?? null

  const reload = useCallback(async () => {
    invalidatePiCliCache()
    setRead((current) => ({ cwd: current.cwd }))
  }, [])

  useEffect(() => {
    if (read.snapshot !== undefined) return
    let cancelled = false
    const finish = (next: PiPackagesSnapshot | null) => {
      if (cancelled) return
      setRead((current) => (current === read ? { ...read, snapshot: next } : current))
    }
    void loadPiPackages(read.cwd).then(finish, () => finish(null))
    return () => {
      cancelled = true
    }
  }, [read])

  const resolved = useMemo(() => {
    if (!snapshot) return []
    return resolvePiPackages(snapshot.user.packages, snapshot.project.packages, {
      // Each scope resolves relative local specs against its own base, so a
      // `./ext` in both files stays two packages rather than collapsing into
      // one and losing an entry.
      user: snapshot.userBaseDir ?? undefined,
      project: snapshot.projectCwd ? `${snapshot.projectCwd}/.pi` : undefined,
    })
  }, [snapshot])

  // The budget and conflict views describe what Pi will actually auto-load, so
  // they read the resolved list and exclude `autoload: false` (disabled) entries.
  const activeSpecs = useMemo(
    () => resolved.filter((entry) => isPiPackageAutoloaded(entry.pkg)).map((entry) => entry.pkg),
    [resolved]
  )

  const relocatedAgentDir = useMemo(() => {
    const userBaseDir = snapshot?.userBaseDir ?? null
    if (!userBaseDir) return undefined
    if (snapshot?.userAgentDirRelocated !== undefined) {
      return snapshot.userAgentDirRelocated ? userBaseDir : undefined
    }
    return /[\\/]\.pi[\\/]agent[\\/]?$/.test(userBaseDir) ? undefined : userBaseDir
  }, [snapshot])

  const mutate = useCallback(
    async (request: PiMutationRequest, { reload: refresh } = { reload: true }) => {
      if (!snapshot) throw new Error("Pi package mutations require a loaded workspace snapshot")
      const outcome = await runPiMutation(request, {
        cwd: snapshot.projectCwd,
        cli: snapshot.cli,
        ...(relocatedAgentDir ? { agentDir: relocatedAgentDir } : {}),
      })
      if (outcome.ok && refresh) await reload()
      return outcome
    },
    [snapshot, relocatedAgentDir, reload]
  )

  const setEnabled = useCallback(
    async (spec: string, scope: PiPackageScope, enabled: boolean) => {
      const result = await setPiPackageEnabled(spec, scope, enabled, { cwd })
      if (result.ok) await reload()
      return result
    },
    [cwd, reload]
  )

  return {
    loading,
    snapshot,
    resolved,
    budget: useMemo(() => computePiContextBudget(activeSpecs), [activeSpecs]),
    overlaps: useMemo(() => detectPiOverlaps(activeSpecs), [activeSpecs]),
    discouraged: useMemo(() => piDiscouragedPackages(activeSpecs), [activeSpecs]),
    piMissing: snapshot ? snapshot.user.missing : false,
    warnings: useMemo(
      () => [...(snapshot?.user.warnings ?? []), ...(snapshot?.project.warnings ?? [])],
      [snapshot]
    ),
    projectPath: cwd ? projectSettingsPath(cwd) : null,
    relocatedAgentDir,
    reload,
    mutate,
    setEnabled,
  }
}
