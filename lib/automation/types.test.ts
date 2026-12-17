import type { Capabilities } from "./types"
import type { Capabilities as PluginCapabilities } from "@cognia/plugin-contract/lib/automation/types"

it("allows old hosts to omit the strict capability and keeps the plugin contract frozen", () => {
  const operations: NonNullable<PluginCapabilities["operations"]> = {
    appSessions: true,
    windowOp: false,
    elementClick: true,
    elementScroll: false,
    invokePatterns: [],
  }
  const host: NonNullable<Capabilities["operations"]> = {
    ...operations,
    strictBackgroundWindow: 1,
    strictBackgroundWindowSlots: 4,
    strictBackgroundWindowFind: 1,
  }
  expect(host.strictBackgroundWindow).toBe(1)
  expect(host.strictBackgroundWindowSlots).toBe(4)
  expect(host.strictBackgroundWindowFind).toBe(1)
  expect(operations).not.toHaveProperty("strictBackgroundWindowFind")
  expect(operations).not.toHaveProperty("strictBackgroundWindowSlots")
  expect(operations).not.toHaveProperty("strictBackgroundWindow")
})
