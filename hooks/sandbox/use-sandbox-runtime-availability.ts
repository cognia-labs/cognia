"use client"

import { useEffect, useSyncExternalStore } from "react"

import { subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { codeSandboxStatus } from "@/lib/ai/code-mode/sandbox-status"
import {
  getSandboxRuntimeAvailability,
  subscribeSandboxRuntimeAvailability,
} from "@/lib/sandbox/runtime-availability"

export function useSandboxRuntimeAvailability() {
  const availability = useSyncExternalStore(
    subscribeSandboxRuntimeAvailability,
    getSandboxRuntimeAvailability,
    getSandboxRuntimeAvailability
  )
  useEffect(() => {
    const check = () => void codeSandboxStatus()
    check()
    return subscribeActiveRemoteTransport(check)
  }, [])
  return availability
}
