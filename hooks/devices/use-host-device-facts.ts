"use client"

/**
 * The Host's own answer about its paired devices: their class, lifecycle,
 * owner and raw capabilities, and who is signed in on it. Read by every
 * surface that decides a grant (`pairedDeviceAccess`), so the device console
 * and the terminal share dialog cannot judge the same device differently.
 */

import { useCallback, useEffect, useState } from "react"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import type { HostDeviceSummaryInput } from "@/lib/devices/types"
import { readHostPerson } from "@/lib/identity/host-person"
import { isTauri, transport } from "@/lib/tauri"

/** `null` when the Host cannot be asked; callers fall back to the mirror. */
export async function readHostDevices(): Promise<Map<string, HostDeviceSummaryInput> | null> {
  if (!isTauri()) return null
  try {
    const rows = await transport.call<HostDeviceSummaryInput[]>("companion_list_devices")
    if (!Array.isArray(rows)) return null
    return new Map(rows.map((row) => [row.deviceId, row]))
  } catch {
    return null
  }
}

/**
 * The person signed in on THIS host — ADR-0149 §5 step two.
 *
 * Read from the host rather than from the renderer's own sign-in state,
 * because `host_bindings.user_id` is the value the capability query actually
 * joins against. Asking the renderer would risk the console explaining a
 * decision the host is not making.
 *
 * `undefined` off the desktop and whenever nobody has signed in, which is the
 * common state and means ownership decides nothing.
 */
export async function readHostPersonId(): Promise<string | undefined> {
  try {
    const person = await readHostPerson(getActiveAccountId())
    return person?.userId ?? undefined
  } catch {
    return undefined
  }
}

export interface HostDeviceFacts {
  /** `undefined` until the first read settles, `null` when the Host cannot be asked. */
  hostDevices: ReadonlyMap<string, HostDeviceSummaryInput> | null | undefined
  hostPersonUserId: string | undefined
}

async function readFacts(): Promise<HostDeviceFacts> {
  const [hostDevices, hostPersonUserId] = await Promise.all([readHostDevices(), readHostPersonId()])
  return { hostDevices, hostPersonUserId }
}

/** The facts once on mount, and again on `refresh`. */
export function useHostDeviceFacts(): HostDeviceFacts & { refresh: () => Promise<void> } {
  const [facts, setFacts] = useState<HostDeviceFacts>({
    hostDevices: undefined,
    hostPersonUserId: undefined,
  })
  const refresh = useCallback(async () => {
    setFacts(await readFacts())
  }, [])
  useEffect(() => {
    let cancelled = false
    void readFacts().then((next) => {
      if (!cancelled) setFacts(next)
    })
    return () => {
      cancelled = true
    }
  }, [])
  return { ...facts, refresh }
}
