"use client"

/**
 * React view of `lib/scheduler/scheduler-host-target.ts`: which schedule the
 * scheduler UI manages (this device vs the paired / remote host), whether a
 * paired host is reachable at all, and a setter that flips the preference.
 * Also resolves the target host's platform + capabilities for the task-type
 * picker (`useSchedulerTargetHost`).
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react"
import {
  describeSchedulerTargetHost,
  pairedSchedulerHostIdentity,
  getEffectiveSchedulerHostTarget,
  isPairedSchedulerHostAvailable,
  setPreferredSchedulerHostTarget,
  subscribeSchedulerManagement,
  type SchedulerHostTarget,
} from "@/lib/scheduler/scheduler-host-target"
import type { SchedulerHostDescriptor } from "@/lib/scheduler/host-support"
import { describeLocalSchedulerHost } from "@/lib/scheduler/host-support"

export interface SchedulerHostTargetState {
  target: SchedulerHostTarget
  pairedAvailable: boolean
  setTarget: (target: SchedulerHostTarget) => void
}

export function useSchedulerHostTarget(): SchedulerHostTargetState {
  const target = useSyncExternalStore(
    subscribeSchedulerManagement,
    getEffectiveSchedulerHostTarget,
    () => "local" as SchedulerHostTarget
  )
  const pairedAvailable = useSyncExternalStore(
    subscribeSchedulerManagement,
    isPairedSchedulerHostAvailable,
    () => false
  )
  const setTarget = useCallback((next: SchedulerHostTarget) => {
    setPreferredSchedulerHostTarget(next)
  }, [])
  return { target, pairedAvailable, setTarget }
}

const localIdentity = () => undefined

/** Platform + capabilities of the host whose schedule is being managed. */
export function useSchedulerTargetHost(target?: SchedulerHostTarget) {
  const { target: effective } = useSchedulerHostTarget()
  const paired = (target ?? effective) === "paired"
  const identity = useSyncExternalStore(
    subscribeSchedulerManagement,
    paired ? pairedSchedulerHostIdentity : localIdentity,
    localIdentity
  )
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt((value) => value + 1), [])
  const [snapshot, setSnapshot] = useState<{
    identity: typeof identity
    attempt: number
    host: SchedulerHostDescriptor | null
  }>()
  useEffect(() => {
    if (!paired) return
    let active = true
    const publish = (host: SchedulerHostDescriptor | null) => {
      if (active) setSnapshot({ identity, attempt, host })
    }
    void describeSchedulerTargetHost("paired").then(publish, () => publish(null))
    return () => {
      active = false
    }
  }, [paired, identity, attempt])
  if (!paired) return { host: describeLocalSchedulerHost(), loading: false, retry }
  const current = snapshot && snapshot.identity === identity && snapshot.attempt === attempt
  return { host: current ? snapshot.host : null, loading: !current, retry }
}
