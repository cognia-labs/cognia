"use client"

import { useEffect } from "react"

import { usePlatform } from "@/hooks/use-platform"

/**
 * Tauri-only provider that installs the desktop-side bridge for the
 * `_rpc/message_update`, `_rpc/message_delete`, and `_rpc/session_list`
 * round-trips. Listens for the Rust HTTP handler's three
 * `companion://message-*-request` / `companion://session-list-request`
 * events, runs the matching Dexie call, and ships the result back through
 * the `companion_message_response` Tauri command.
 *
 * All four Tauri-only bridge modules load dynamically inside the effect after
 * the `platform !== "tauri"` guard so neither web builds nor the initial
 * `app-frame` chunk statically pull the ~2,100-file companion/WASM/CLI bridge
 * graph.
 */
export function DesktopMessageSourceProvider({ children }: { children: React.ReactNode }) {
  const platform = usePlatform()

  useEffect(() => {
    if (platform !== "tauri") return
    const teardowns: Array<() => void> = []
    let cancelled = false

    const install = (loader: () => Promise<() => void>) => {
      void loader().then((unsub) => {
        if (cancelled) {
          unsub()
          return
        }
        teardowns.push(unsub)
      })
    }

    install(() =>
      import("@/lib/companion/desktop-message-source").then((m) => m.installDesktopMessageSource())
    )
    install(() =>
      import("@/lib/companion/desktop-write-source").then((m) => m.installDesktopWriteSource())
    )
    // R-11 (A6): reconcile persisted external-agent config revision leases
    // orphaned by a previous Desktop Host hard exit / crash.
    void Promise.all([
      import("@/lib/ai/agent/external/policy/run-admission"),
      import("@/lib/ai/agent/external/runtimes/remote/remote-run-service"),
    ])
      .then(([{ reconcileExternalAgentRunLeases }, { listActiveExternalAgentLeaseRunIds }]) => {
        if (cancelled) return
        return reconcileExternalAgentRunLeases(new Set(listActiveExternalAgentLeaseRunIds()))
      })
      .catch(() => undefined)
    // CLI bridge renderer round-trips (twin context / agent teams) ride the
    // same provider lifecycle — Tauri-only, torn down with the others.
    install(() =>
      import("@/lib/cli-bridge/renderer-request-source").then((m) =>
        m.installCliRendererRequestSource()
      )
    )
    // WASM plugin capability bridge (ADR-0013 api-version 0.2): `ai.generate-
    // text` and `workflow.emit-event` need the provider chain, the PII gate,
    // and the trigger registry, all of which live here in the renderer. Same
    // Tauri-only lifecycle; on web/mobile the host answers HOST_UNAVAILABLE
    // rather than emulating them.
    install(() =>
      import("@/lib/plugin/wasm-bridge").then((m) => m.installWasmRendererRequestSource())
    )

    return () => {
      cancelled = true
      for (const fn of teardowns) {
        try {
          fn()
        } catch {
          /* best-effort */
        }
      }
    }
  }, [platform])

  return <>{children}</>
}
