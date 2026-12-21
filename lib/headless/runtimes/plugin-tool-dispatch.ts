/** Sidecar tool responses must be available before connectors accept turns. */
import { registerHeadlessRuntime } from "../registry"

registerHeadlessRuntime({
  name: "plugin-tool-dispatch",
  criticality: "required",
  hosts: ["brain"],
  start: async () => {
    const { subscribePluginToolDispatchBridge } =
      await import("@/lib/claude/plugin-tool-dispatch-bridge")
    return subscribePluginToolDispatchBridge()
  },
})
