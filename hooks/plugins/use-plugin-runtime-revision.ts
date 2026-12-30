"use client"

import { useSyncExternalStore } from "react"

import { isBootCapabilityReady, subscribeBootCapabilities } from "@/lib/boot/capabilities"
import {
  getSettledRuntimeTargetRevision,
  subscribeRuntimeTargetTransitions,
} from "@/lib/runtime/runtime-target-lifecycle"

export function getPluginRuntimeRevision(): number | null {
  return isBootCapabilityReady("plugin-runtime") ? getSettledRuntimeTargetRevision() : null
}

function subscribe(listener: () => void) {
  const stopBoot = subscribeBootCapabilities(listener)
  const stopTarget = subscribeRuntimeTargetTransitions(listener)
  return () => {
    stopBoot()
    stopTarget()
  }
}

export function usePluginRuntimeRevision(): number | null {
  return useSyncExternalStore(subscribe, getPluginRuntimeRevision, () => null)
}
