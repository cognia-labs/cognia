import { reconcileAgentBindings } from "./agent-bindings"

interface Bound {
  deviceId: string
  available: boolean
}

function harness(allowed: Record<string, boolean>, initiallyBound: string[] = []) {
  const bound = new Map<string, Bound>(
    initiallyBound.map((session) => [session, { deviceId: "kept", available: true }])
  )
  const asked: string[] = []
  return {
    bound,
    asked,
    deps: {
      driveAllowed: async (deviceId: string) => {
        asked.push(deviceId)
        return allowed[deviceId] === true
      },
      bindingState: (sessionId: string) => {
        const entry = bound.get(sessionId)
        return entry ? { available: entry.available } : null
      },
      bind: (sessionId: string, deviceId: string) => {
        bound.set(sessionId, { deviceId, available: true })
      },
      markUnavailable: (sessionId: string) => {
        const entry = bound.get(sessionId)
        if (entry) bound.set(sessionId, { ...entry, available: false })
      },
    },
  }
}

describe("reconcileAgentBindings", () => {
  it("binds conversations whose browser may be driven and stops those whose may not", async () => {
    const h = harness({ "browser-a": true, "browser-b": false }, ["s-old-b"])
    const result = await reconcileAgentBindings({
      ...h.deps,
      rows: [
        { sessionId: "s1", deviceId: "browser-a" },
        { sessionId: "s-old-b", deviceId: "browser-b" },
        { deviceId: "browser-a" },
      ],
    })
    expect(result).toEqual({ bound: 1, unbound: 1 })
    expect(h.bound.get("s1")).toEqual({ deviceId: "browser-a", available: true })
    // B09: kept, marked unavailable, so the router refuses instead of quietly
    // acting in another backend.
    expect(h.bound.get("s-old-b")).toEqual({ deviceId: "kept", available: false })
  })

  it("records a conversation whose browser lost the grant as unavailable after a restart", async () => {
    const h = harness({ "browser-b": false })
    const result = await reconcileAgentBindings({
      ...h.deps,
      rows: [{ sessionId: "s1", deviceId: "browser-b" }],
    })
    expect(result).toEqual({ bound: 0, unbound: 1 })
    expect(h.bound.get("s1")).toEqual({ deviceId: "browser-b", available: false })
    // Reconciling again changes nothing.
    expect(
      await reconcileAgentBindings({
        ...h.deps,
        rows: [{ sessionId: "s1", deviceId: "browser-b" }],
      })
    ).toEqual({ bound: 0, unbound: 0 })
  })

  it("makes an unavailable binding available again when the grant comes back", async () => {
    const h = harness({ "browser-a": true })
    h.bound.set("s1", { deviceId: "browser-a", available: false })
    const result = await reconcileAgentBindings({
      ...h.deps,
      rows: [{ sessionId: "s1", deviceId: "browser-a" }],
    })
    expect(result).toEqual({ bound: 1, unbound: 0 })
    expect(h.bound.get("s1")).toEqual({ deviceId: "browser-a", available: true })
  })

  it("keeps an existing binding (and its starting tab) and asks once per browser", async () => {
    const h = harness({ "browser-a": true }, ["s1"])
    await reconcileAgentBindings({
      ...h.deps,
      rows: [
        { sessionId: "s1", deviceId: "browser-a" },
        { sessionId: "s2", deviceId: "browser-a" },
      ],
    })
    expect(h.bound.get("s1")?.deviceId).toBe("kept")
    expect(h.bound.get("s2")?.deviceId).toBe("browser-a")
    expect(h.asked).toEqual(["browser-a"])
  })

  it("lets the newest row decide a conversation started from two browsers", async () => {
    const h = harness({ "browser-a": false, "browser-b": true })
    await reconcileAgentBindings({
      ...h.deps,
      rows: [
        { sessionId: "s1", deviceId: "browser-b" },
        { sessionId: "s1", deviceId: "browser-a" },
      ],
    })
    expect(h.bound.get("s1")).toEqual({ deviceId: "browser-b", available: true })
  })
})
