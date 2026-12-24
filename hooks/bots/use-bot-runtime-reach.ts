"use client"

import { useSyncExternalStore } from "react"

import { resolveBotRuntimeReach, type BotRuntimeReach } from "@/lib/bot/console/runtime-reach"
import { subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"

/**
 * Re-read when this shell starts or stops driving a remote host.
 *
 * The same subscription `BotRuntimeInitializer` uses, for the same reason: a
 * desktop pairs with a remote Cognia long after boot, and a notice that read
 * the answer once at mount would keep claiming this machine is draining a
 * queue it has since handed over.
 */
export function useBotRuntimeReach(): BotRuntimeReach {
  return useSyncExternalStore(
    (onChange) => subscribeActiveRemoteTransport(() => onChange()),
    () => resolveBotRuntimeReach(),
    // The server snapshot cannot consult a browser-only registry, and the
    // narrowest honest answer during prerender is "we do not know of a host".
    () => "none" as const
  )
}
