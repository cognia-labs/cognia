/**
 * Headless registration of the A2UI dispatch subscription (ADR-0059).
 *
 * The sidecar's `a2ui_dispatch` lines reach the headless Node backend over
 * `/ws/events`; the injected bridge feeds them into the same
 * `useA2UIStore.processMessage` pipeline the desktop uses, so connector
 * A2UI projections (`lib/connectors/a2ui-bridge`) work server-side.
 */
import { registerHeadlessRuntime } from "../registry"

registerHeadlessRuntime({
  name: "a2ui-dispatch",
  criticality: "optional",
  hosts: ["brain"],
  start: async (ctx) => {
    const { subscribeA2UIDispatch } = await import("@/lib/a2ui/ipc")
    return subscribeA2UIDispatch({ bridge: ctx.bridge })
  },
})
