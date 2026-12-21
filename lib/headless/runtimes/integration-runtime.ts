import { registerHeadlessRuntime } from "../registry"

registerHeadlessRuntime({
  name: "integration-runtime",
  criticality: "optional",
  hosts: ["brain"],
  start: async () => {
    const { startIntegrationRuntime } = await import("@/lib/integrations/runtime")
    return startIntegrationRuntime()
  },
})
