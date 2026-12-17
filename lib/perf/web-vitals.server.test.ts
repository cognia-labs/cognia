import { createWebVitalsStore } from "./web-vitals"

const mockLoadTelemetry = jest.fn()
jest.mock("@/lib/telemetry/web-vitals", () => mockLoadTelemetry())
jest.mock("@/lib/telemetry/events/track-event", () => mockLoadTelemetry())

it("does not load browser telemetry for metrics or visit summaries on the server", async () => {
  const store = createWebVitalsStore({
    supportedEntryTypes: () => ["paint"],
    context: () => ({ route: "/", runtime: "browser", appVersion: "1.0.0" }),
  })
  const disconnect = store.connect()
  try {
    store.updateSettings({ enabled: true, reporting: true })
    const metric = { name: "FCP", id: "first", value: 120, delta: 120, rating: "good" }
    store.ingest({ ...metric, navigationType: "navigate" })
    expect(store.getSnapshot().delivery.FCP?.status).toBe("pending")
    store.ingest({
      ...metric,
      navigationType: "soft-navigation",
      navigationId: "second",
      id: "second",
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(store.getSnapshot().softNavigations).toHaveLength(1)
    expect(mockLoadTelemetry).not.toHaveBeenCalled()
  } finally {
    disconnect()
  }
})
