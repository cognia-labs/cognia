/**
 * @jest-environment jsdom
 */
import {
  capabilitiesForCompanionReport,
  installCapabilityReporter,
  type CapabilityReporterDeps,
} from "./capability-reporter"
import type { CompanionPlaneHealth } from "@/lib/tauri/transport-companion"

function makeTransport(rpc: CompanionPlaneHealth["rpc"]) {
  const handlers = new Set<(health: CompanionPlaneHealth) => void>()
  // Over the relay the event socket never opens, so `events` stays out of it.
  let health: CompanionPlaneHealth = { rpc, events: "idle" }
  const call = jest.fn(async (_name: string, _args?: Record<string, unknown>) => null)
  const transport: CapabilityReporterDeps = {
    call,
    planes: {
      getPlaneHealth: () => health,
      onPlaneHealthChange: (handler) => {
        handlers.add(handler)
        return () => handlers.delete(handler)
      },
    },
  }
  const setState = (next: CompanionPlaneHealth["rpc"]) => {
    health = { ...health, rpc: next }
    for (const h of handlers) h(health)
  }
  return { transport, call, setState, handlers }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("installCapabilityReporter", () => {
  it("reports immediately when the Host answers already", async () => {
    const { transport, call } = makeTransport("ready")
    const dispose = installCapabilityReporter(transport)
    await flush()
    expect(call).toHaveBeenCalledTimes(1)
    const [name, args] = call.mock.calls[0]
    expect(name).toBe("device_capabilities_report")
    // jsdom → web baseline.
    expect(args).toEqual({ capabilities: ["webview"] })
    dispose()
  })

  it("waits for the first answer, whichever carrier brings it (C02)", async () => {
    const { transport, call, setState } = makeTransport("unknown")
    const dispose = installCapabilityReporter(transport)
    await flush()
    expect(call).not.toHaveBeenCalled()
    setState("ready")
    await flush()
    expect(call).toHaveBeenCalledTimes(1)
    dispose()
  })

  it("dedupes an unchanged manifest across reconnects", async () => {
    const { transport, call, setState } = makeTransport("ready")
    const dispose = installCapabilityReporter(transport)
    await flush()
    setState("unavailable")
    setState("ready")
    await flush()
    expect(call).toHaveBeenCalledTimes(1)
    dispose()
  })

  it("retries when the Host next answers after a failed report", async () => {
    const { transport, call, setState } = makeTransport("ready")
    call.mockRejectedValueOnce(new Error("boom"))
    const dispose = installCapabilityReporter(transport)
    await flush()
    expect(call).toHaveBeenCalledTimes(1)
    // Failure must not poison the dedupe key — reconnect retries.
    setState("unavailable")
    setState("ready")
    await flush()
    expect(call).toHaveBeenCalledTimes(2)
    dispose()
  })

  it("teardown unsubscribes from plane health", async () => {
    const { transport, call, setState, handlers } = makeTransport("unknown")
    const dispose = installCapabilityReporter(transport)
    dispose()
    expect(handlers.size).toBe(0)
    setState("ready")
    await flush()
    expect(call).not.toHaveBeenCalled()
  })
})

describe("capabilitiesForCompanionReport", () => {
  it("advertises thread handoff only from a phone that is listening for one", () => {
    const capabilities = ["webview", "thread-handoff-v1"]
    expect(capabilitiesForCompanionReport(capabilities, "mobile", false)).toEqual(["webview"])
    expect(capabilitiesForCompanionReport(capabilities, "mobile", true)).toEqual(capabilities)
    expect(capabilitiesForCompanionReport(capabilities, "tauri", false)).toEqual(capabilities)
  })
})
