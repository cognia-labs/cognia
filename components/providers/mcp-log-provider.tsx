"use client"

// Top-level provider that subscribes to the sidecar's per-MCP-server `mcp_log`
// events and forwards each into the unified logger (see
// `lib/mcp/log-bridge.ts`). Mount once in the app layout — without it, MCP
// server connect/error/stderr diagnostics never reach the GUI's log pipeline,
// so `<LogPanel sources={["mcp"]} />` (Settings → MCP → Health & Logs, and the
// `/logs` page) stays empty of outbound-server logs.
//
// Tauri-only. No-op on the plain web because `onClaudeMessage` requires the IPC
// listener which only exists inside the desktop / companion shell.

import { useEffect, useRef } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { hydrateMcpChatSurfaces } from "@/lib/external-services/providers/mcp-chat"
import { subscribeToMcpLogs } from "@/lib/mcp/log-bridge"
import { settingsHref } from "@/lib/settings/deep-link"
import { isTauri } from "@/lib/tauri"

export function McpLogProvider({ children }: { children: React.ReactNode }) {
  const tAuth = useTranslations("mcp.auth")
  const router = useRouter()
  const tAuthRef = useRef(tAuth)
  const routerRef = useRef(router)

  useEffect(() => {
    tAuthRef.current = tAuth
    routerRef.current = router
  }, [tAuth, router])

  useEffect(() => {
    if (!isTauri()) return
    let unlisten: (() => void) | null = null
    let cancelled = false

    void hydrateMcpChatSurfaces().catch((err) => {
      console.warn("mcp-log-provider: hydrate chat surfaces failed", err)
    })

    void (async () => {
      try {
        const fn = await subscribeToMcpLogs({
          onNeedsAuth: (serverName) => {
            toast.warning(tAuthRef.current("needsAuthToast", { name: serverName }), {
              action: {
                label: tAuthRef.current("openSettings"),
                onClick: () => {
                  routerRef.current.push(settingsHref("mcp"))
                },
              },
            })
          },
        })
        if (cancelled) {
          fn()
        } else {
          unlisten = fn
        }
      } catch (err) {
        // Listener registration only fails when the IPC bus is unavailable;
        // log + carry on so the rest of the app still renders.
        console.warn("mcp-log-provider: subscribe failed", err)
      }
    })()

    return () => {
      cancelled = true
      if (unlisten) unlisten()
    }
  }, [])

  return <>{children}</>
}
