"use client"

import { useCallback } from "react"

import { useStartupPolicy } from "@/hooks/recovery/use-startup-policy"
import { getPluginManager } from "@/lib/plugin/core/manager"
import type { AdmissionVerdict } from "@/lib/plugin/core/startup-admission"
import {
  describeStartupHold,
  startupHoldRequest,
  type StartupHoldAction,
  type StartupHoldView,
} from "@/lib/plugin/core/startup-hold-view"
import type { PluginSource } from "@/types/plugin"

/** Test seam, kept under the plugin page's name. */
export { __resetStartupPolicyForTesting as __resetStartupHoldsForTesting } from "@/hooks/recovery/use-startup-policy"

const ADMITTED: AdmissionVerdict = { admitted: true, isolate: false }

/** A plugin as the plugin page holds it: the installed row's identity. */
export interface StartupHoldSubject {
  id: string
  version?: string
  source: string
}

/** This boot's verdict, which a policy change never alters mid-start. */
function currentVerdict(plugin: StartupHoldSubject) {
  try {
    // A source this build does not know is not `builtin`: a user plugin.
    return getPluginManager().startupVerdict({
      manifest: { id: plugin.id },
      source: plugin.source as PluginSource,
    })
  } catch {
    // No manager yet (or none on this host): nothing was held by it.
    return ADMITTED
  }
}

export interface StartupHoldsState {
  /** Whether this host keeps a startup policy (the desktop). */
  available: boolean
  viewFor(plugin: StartupHoldSubject): StartupHoldView
  act(action: StartupHoldAction, plugin: StartupHoldSubject): Promise<boolean>
  pending: boolean
  /** The last failed change, as the native side reported it. */
  error: string | null
}

/** The plugin page's view of the startup policy (ADR-0260), on the shared read. */
export function useStartupHolds(): StartupHoldsState {
  const policy = useStartupPolicy()
  const { status, apply } = policy

  const viewFor = useCallback<StartupHoldsState["viewFor"]>(
    (plugin) =>
      describeStartupHold({
        verdict: currentVerdict(plugin),
        policy: status?.policy?.plugins[plugin.id],
        installedVersion: plugin.version,
      }),
    [status]
  )

  const act = useCallback<StartupHoldsState["act"]>(
    (action, plugin) =>
      apply(startupHoldRequest(action, { id: plugin.id, version: plugin.version })),
    [apply]
  )

  return {
    available: policy.available,
    viewFor,
    act,
    pending: policy.pending,
    error: policy.error,
  }
}
