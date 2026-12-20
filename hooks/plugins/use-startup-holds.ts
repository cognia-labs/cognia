"use client"

import { useCallback } from "react"

import { useHostStartupStatus } from "@/hooks/recovery/use-host-startup-status"
import { useStartupPolicy } from "@/hooks/recovery/use-startup-policy"
import { getPluginManager } from "@/lib/plugin/core/manager"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { admitPlugin, type AdmissionVerdict } from "@/lib/plugin/core/startup-admission"
import type { HostStartupStatus } from "@/lib/recovery/host-startup-status"
import {
  describeStartupHold,
  startupHoldRequest,
  type StartupHoldAction,
  type StartupHoldView,
} from "@/lib/plugin/core/startup-hold-view"
import type { PluginSource } from "@cognia/plugin-contract/types/plugin/index"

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

/**
 * On a paired client: the Host's verdict for this start, from the decision
 * its plugin runtime claimed. The mirrored rows carry no hold of their own.
 */
function hostVerdict(status: HostStartupStatus, plugin: StartupHoldSubject): AdmissionVerdict {
  return admitPlugin(status.current ?? null, {
    id: plugin.id,
    source: plugin.source as PluginSource,
  })
}

export interface StartupHoldsState {
  /** Whether there is a startup policy to show: this desktop's, or the paired Host's. */
  available: boolean
  /**
   * The policy is the paired Host's (ADR-0260 §8): shown, never changed here.
   * Every view's `actions` is empty; the Host's own entries change it.
   */
  readOnly: boolean
  viewFor(plugin: StartupHoldSubject): StartupHoldView
  act(action: StartupHoldAction, plugin: StartupHoldSubject): Promise<boolean>
  pending: boolean
  /** The last failed change, as the native side reported it. */
  error: string | null
}

/**
 * The plugin page's view of the startup policy (ADR-0260), on the shared read:
 * this desktop's own policy, or on a paired client the Host's, read-only.
 */
export function useStartupHolds(): StartupHoldsState {
  const policy = useStartupPolicy()
  const { status, apply } = policy
  const mirrored = isMirroredPluginClient()
  const host = useHostStartupStatus(mirrored).status

  const viewFor = useCallback<StartupHoldsState["viewFor"]>(
    (plugin) => {
      if (mirrored) {
        if (!host) return describeStartupHold({ verdict: ADMITTED })
        const hold = host.plugins[plugin.id]
        const view = describeStartupHold({
          verdict: hostVerdict(host, plugin),
          policy: hold ? { hold } : undefined,
          installedVersion: plugin.version,
        })
        return { ...view, actions: [] }
      }
      return describeStartupHold({
        verdict: currentVerdict(plugin),
        policy: status?.policy?.plugins[plugin.id],
        installedVersion: plugin.version,
      })
    },
    [mirrored, host, status]
  )

  const act = useCallback<StartupHoldsState["act"]>(
    async (action, plugin) => {
      // No view offers an action on a paired client; refuse one anyway.
      if (mirrored) return false
      return apply(startupHoldRequest(action, { id: plugin.id, version: plugin.version }))
    },
    [mirrored, apply]
  )

  if (mirrored) {
    return { available: host !== null, readOnly: true, viewFor, act, pending: false, error: null }
  }
  return {
    available: policy.available,
    readOnly: false,
    viewFor,
    act,
    pending: policy.pending,
    error: policy.error,
  }
}
