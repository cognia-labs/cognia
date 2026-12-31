/** Headless registration for the live Node PluginManager (ADR-0059). */

import type { HeadlessPluginChange, HeadlessTeardown } from "@/lib/headless/types"
import { setHeadlessPluginRuntimeReady } from "@/lib/plugin/lifecycle/runtime-state"

import { registerHeadlessRuntime } from "../registry"

function parsePluginChange(payload: unknown): HeadlessPluginChange | null {
  if (!payload || typeof payload !== "object") return null
  const value = payload as Record<string, unknown>
  // A committed staged update follows the same disk rediscovery as install.
  const action = value.action === "updated" ? "installed" : value.action
  if (action !== "installed" && action !== "restored" && action !== "uninstalled") {
    return null
  }
  if (typeof value.pluginId !== "string" || !value.pluginId.trim()) return null
  if (
    value.accountId !== undefined &&
    value.accountId !== null &&
    typeof value.accountId !== "string"
  ) {
    return null
  }
  return {
    action,
    pluginId: value.pluginId,
    accountId: value.accountId as string | null | undefined,
  }
}

registerHeadlessRuntime({
  name: "plugin-runtime",
  criticality: "required",
  hosts: ["brain"],
  start: async (ctx) => {
    setHeadlessPluginRuntimeReady(false)
    const runtime = ctx.pluginRuntime
    if (!runtime) throw new Error("plugin-runtime requires a Node plugin host adapter")
    const [
      { transport },
      { startPluginHookSources },
      { SystemEvents, emitSystemBusEvent },
      { disposeOsSandboxExec },
      { disposeMicrovmAdapters },
    ] = await Promise.all([
      import("@/lib/tauri"),
      import("@/lib/plugin/messaging/start-plugin-hook-sources"),
      import("@/lib/plugin/messaging/message-bus"),
      import("@/lib/sandbox/os-exec-bridge"),
      import("@/lib/sandbox/microvm-bridge"),
    ])
    const stops: HeadlessTeardown[] = [startPluginHookSources()]
    const warnOnCleanup = (error: unknown) =>
      ctx.log(
        "warn",
        `plugin runtime cleanup failed: ${error instanceof Error ? error.message : String(error)}`
      )
    const release = async (from = 0) => {
      const owners = stops.splice(from).reverse()
      const results = await Promise.allSettled(owners.map(async (stop) => stop()))
      for (const [i, result] of results.entries()) {
        if (result.status === "rejected") {
          stops.push(owners[i])
          warnOnCleanup(result.reason)
        }
      }
      return results.find((result) => result.status === "rejected")
    }
    let pending = Promise.resolve()
    let started = false
    const shutdown = async (closing: boolean) => {
      setHeadlessPluginRuntimeReady(false)
      const failure = await release()
      await pending
      try {
        if (started) {
          if (closing) emitSystemBusEvent(SystemEvents.APP_CLOSING, {})
          await runtime.stop?.()
          started = false
        }
      } finally {
        // The adapter can register either provider before startup completes.
        await Promise.allSettled([disposeMicrovmAdapters(), disposeOsSandboxExec()])
      }
      if (failure) throw failure.reason
    }

    try {
      await runtime.start()
      started = true

      // Providers registered during start; finish disconnects a crash
      // interrupted (ADR-0246 §5), in the background.
      void import("@/lib/plugin/auth/connection-manager")
        .then(({ sweepTombstoned }) => sweepTombstoned())
        .catch((error) =>
          ctx.log(
            "warn",
            `auth tombstone cleanup unavailable: ${error instanceof Error ? error.message : String(error)}`
          )
        )

      // Keep character-pack warnings in step with the theme-pack registry. Pure
      // in-process registry subscription — no Tauri, no DOM — but it booted only
      // from `PluginRuntimeInitializer`, so on a cloud host pack warnings went
      // stale the moment a pack was added or removed (ADR-0059).
      const { installPackWarningRefreshWiring } =
        await import("@/lib/plugin/character-pack/warning-refresh-wiring")
      stops.push(installPackWarningRefreshWiring())
      const { installPluginRuntimeLogBridge } =
        await import("@/lib/plugin/devtools/plugin-log-bridge")
      stops.push(installPluginRuntimeLogBridge())

      // Cogsets (ADR-0209). A headless host owns its plugin runtime, so it owns
      // the cogset state too: a paired client's switch arrives here as
      // `plugin_cogset_activate` and the follower applies it. Best effort — a
      // cogset failure must not take the plugin runtime down with it.
      const beforeCogsets = stops.length
      try {
        const [
          { ensureDefaultCogsetOnHost },
          { startDefaultCogsetWriteThrough },
          { startDefaultCogsetFollower },
        ] = await Promise.all([
          import("@/lib/plugin/cogset/bootstrap-default"),
          import("@/lib/plugin/cogset/write-through"),
          import("@/lib/plugin/cogset/follower"),
        ])
        await ensureDefaultCogsetOnHost()
        stops.push((await startDefaultCogsetWriteThrough()).stop)
        stops.push((await startDefaultCogsetFollower()).stop)
      } catch (error) {
        await release(beforeCogsets)
        ctx.log(
          "warn",
          `cogsets failed to start: ${error instanceof Error ? error.message : String(error)}`
        )
      }

      const unsubscribe = transport.subscribe<unknown>("plugin://runtime-changed", (payload) => {
        const change = parsePluginChange(payload)
        if (!change) {
          ctx.log("warn", "plugin runtime ignored a malformed change event")
          return
        }
        if (change.accountId && change.accountId !== ctx.localAccountId) return
        pending = pending
          .then(() => runtime.reconcile(change))
          .catch((error) => {
            ctx.log(
              "error",
              `plugin runtime reconcile failed for ${change.pluginId}: ${
                error instanceof Error ? error.message : String(error)
              }`
            )
          })
      })

      stops.push(unsubscribe)
      setHeadlessPluginRuntimeReady(true)
      emitSystemBusEvent(SystemEvents.APP_READY, {})
      return () => shutdown(true)
    } catch (error) {
      await shutdown(false).catch(warnOnCleanup)
      throw error
    }
  },
})
