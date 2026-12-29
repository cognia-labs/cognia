/**
 * Headless registration of the desktop message, write, and orchestration sources
 * (ADR-0059).
 *
 * Reuses the same three plain-TS installers as Desktop: message/session RPCs,
 * the generic desktop-write channel, and the External Bridge orchestration
 * proxy. Composed teardown runs in reverse order.
 */
import { registerHeadlessRuntime } from "../registry"

registerHeadlessRuntime({
  name: "desktop-message-source",
  criticality: "required",
  hosts: ["brain", "person-brain"],
  start: async (ctx) => {
    const { installDesktopMessageSource } = await import("@/lib/companion/desktop-message-source")
    const unsubMessages = await installDesktopMessageSource({
      bridge: ctx.bridge,
      partition: ctx.host === "person-brain",
    })
    let unsubWrites: (() => void) | undefined
    let unsubOrchestration: () => void = () => undefined
    try {
      // Loaded only now: it reaches far more code, and a client's first
      // session list must not wait for that.
      await ctx.settleRequests?.()
      const { installDesktopWriteSource } = await import("@/lib/companion/desktop-write-source")
      unsubWrites = await installDesktopWriteSource({
        bridge: ctx.bridge,
        ...(ctx.host === "person-brain" ? { partition: true } : {}),
      })
      // A person brain is data-only: it never proxies orchestration.
      if (ctx.host !== "person-brain") {
        const { installOrchestrationDispatchSource } =
          await import("@/lib/external-bridge/orchestration-ipc")
        unsubOrchestration = await installOrchestrationDispatchSource({
          bridge: ctx.bridge,
          onError: (error) =>
            ctx.log(
              "error",
              `orchestration proxy response failed: ${
                error instanceof Error ? error.message : String(error)
              }`
            ),
        })
      }
    } catch (error) {
      try {
        unsubWrites?.()
      } finally {
        unsubMessages()
      }
      throw error
    }
    return () => {
      try {
        unsubOrchestration()
      } finally {
        try {
          unsubWrites?.()
        } finally {
          unsubMessages()
        }
      }
    }
  },
})
