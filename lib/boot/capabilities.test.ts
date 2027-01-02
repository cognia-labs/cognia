import {
  BOOT_CAPABILITIES,
  __resetBootCapabilitiesForTesting,
  ensureBootCapability,
  getBootDiagnosticsSnapshot,
  getBootProfile,
  isBootCapabilityReady,
  invalidateBootCapability,
  isBootCapabilityRequested,
  markBootCapabilityFailed,
  markBootCapabilityReady,
  requestEveryBootCapability,
  resolveBootProfile,
  subscribeBootCapabilities,
} from "./capabilities"

it("retires readiness on target change while retaining demand and settling old waiters", async () => {
  __resetBootCapabilitiesForTesting("main")
  const first = ensureBootCapability("plugin-runtime")
  invalidateBootCapability("plugin-runtime")
  await expect(first).rejects.toThrow()
  expect(isBootCapabilityRequested("plugin-runtime")).toBe(true)
  const fresh = ensureBootCapability("plugin-runtime")
  expect(isBootCapabilityReady("plugin-runtime")).toBe(false)
  markBootCapabilityReady("plugin-runtime")
  await fresh
  expect(isBootCapabilityReady("plugin-runtime")).toBe(true)
  invalidateBootCapability("plugin-runtime")
  expect(isBootCapabilityReady("plugin-runtime")).toBe(false)
})

describe("resolveBootProfile", () => {
  it("allows main only in development", () => {
    expect(resolveBootProfile("development", "main")).toBe("main")
    expect(resolveBootProfile("production", "main")).toBe("eager")
    expect(resolveBootProfile("test", "main")).toBe("eager")
  })

  it("defaults development to main while invalid values stay eager", () => {
    expect(resolveBootProfile("development", undefined)).toBe("main")
    expect(resolveBootProfile("development", "unexpected")).toBe("eager")
  })
})

describe("boot capability coordination", () => {
  beforeEach(() => __resetBootCapabilitiesForTesting("main"))

  it("requests only core chat initially in the main profile", () => {
    expect(getBootProfile()).toBe("main")
    expect(isBootCapabilityRequested("core-chat")).toBe(true)
    expect(isBootCapabilityRequested("plugin-runtime")).toBe(false)
    expect(getBootDiagnosticsSnapshot()).toEqual({
      profile: "main",
      requested: ["core-chat"],
      ready: [],
      pending: [],
    })
  })

  it("starts the eager profile with the chat alone too, and the rest when told", () => {
    __resetBootCapabilitiesForTesting("eager")
    expect(BOOT_CAPABILITIES.filter(isBootCapabilityRequested)).toEqual(["core-chat"])

    const changed = jest.fn()
    const unsubscribe = subscribeBootCapabilities(changed)
    requestEveryBootCapability()
    requestEveryBootCapability()
    unsubscribe()

    expect(BOOT_CAPABILITIES.every(isBootCapabilityRequested)).toBe(true)
    // One change for all of them: each one would render every initializer again.
    expect(changed).toHaveBeenCalledTimes(1)
    expect(getBootDiagnosticsSnapshot().pending).toEqual([])
  })

  it("keeps a capability somebody already waits for when the rest is requested", async () => {
    __resetBootCapabilitiesForTesting("eager")
    const waiter = ensureBootCapability("plugin-runtime")
    requestEveryBootCapability()
    expect(getBootDiagnosticsSnapshot().pending).toEqual(["plugin-runtime"])
    markBootCapabilityReady("plugin-runtime")
    await expect(waiter).resolves.toBeUndefined()
  })

  it("deduplicates concurrent requests and resolves only when the capability is ready", async () => {
    const first = ensureBootCapability("workflow-automation")
    const second = ensureBootCapability("workflow-automation")
    let settled = false
    void first.then(() => {
      settled = true
    })

    expect(first).toBe(second)
    expect(isBootCapabilityRequested("workflow-automation")).toBe(true)
    expect(isBootCapabilityRequested("plugin-runtime")).toBe(true)
    await Promise.resolve()
    expect(settled).toBe(false)

    markBootCapabilityReady("workflow-automation")
    await Promise.resolve()
    expect(settled).toBe(false)
    markBootCapabilityReady("plugin-runtime")
    await expect(first).resolves.toBeUndefined()
  })

  it("keeps a mounted capability pending for every caller until its dependency is ready", async () => {
    // The audit's sequence: plugin-runtime held back, integrations requested,
    // then integrations' initializer reports before its dependency does.
    const first = ensureBootCapability("integrations")
    markBootCapabilityReady("integrations")
    const second = ensureBootCapability("integrations")
    let settled = 0
    void first.then(() => (settled += 1))
    void second.then(() => (settled += 1))
    await Promise.resolve()
    await Promise.resolve()

    expect(second).toBe(first)
    expect(settled).toBe(0)
    expect(isBootCapabilityReady("integrations")).toBe(false)
    const waiting = getBootDiagnosticsSnapshot()
    expect(waiting.ready).toEqual([])
    expect(waiting.pending).toEqual(["plugin-runtime", "integrations"])

    markBootCapabilityReady("plugin-runtime")
    await Promise.all([first, second])
    expect(settled).toBe(2)
    expect(isBootCapabilityReady("integrations")).toBe(true)
    expect(getBootDiagnosticsSnapshot()).toMatchObject({
      ready: ["plugin-runtime", "integrations"],
      pending: [],
    })
  })

  it("holds a group the eager profile mounted before plugin-runtime until it is ready", async () => {
    __resetBootCapabilitiesForTesting("eager")
    markBootCapabilityReady("knowledge-agents")
    expect(isBootCapabilityReady("knowledge-agents")).toBe(false)
    expect(getBootDiagnosticsSnapshot().pending).toContain("knowledge-agents")
    const waiter = ensureBootCapability("knowledge-agents")

    markBootCapabilityReady("plugin-runtime")
    await waiter
    expect(isBootCapabilityReady("knowledge-agents")).toBe(true)
    expect(getBootDiagnosticsSnapshot().pending).toEqual([])
  })

  it("marks a capability with no pending dependency ready at once", async () => {
    markBootCapabilityReady("plugin-runtime")
    expect(isBootCapabilityReady("plugin-runtime")).toBe(true)
    markBootCapabilityReady("desktop-tools")
    expect(isBootCapabilityReady("desktop-tools")).toBe(true)
    await expect(ensureBootCapability("desktop-tools")).resolves.toBeUndefined()
  })

  it("holds selection-toolbar-host until both desktop-tools and its own listeners are ready (#14)", async () => {
    const waiter = ensureBootCapability("selection-toolbar-host")
    let resolved = false
    void waiter.then(() => {
      resolved = true
    })
    markBootCapabilityReady("plugin-runtime")
    markBootCapabilityReady("desktop-tools")
    await Promise.resolve()
    await Promise.resolve()
    expect(resolved).toBe(false)
    expect(isBootCapabilityReady("selection-toolbar-host")).toBe(false)

    markBootCapabilityReady("selection-toolbar-host")
    await waiter
    expect(resolved).toBe(true)
    expect(isBootCapabilityReady("selection-toolbar-host")).toBe(true)
  })

  it("rejects a failed load and allows the next request to retry", async () => {
    const first = ensureBootCapability("integrations")
    markBootCapabilityReady("plugin-runtime")
    markBootCapabilityFailed("integrations", new Error("chunk failed"))
    await expect(first).rejects.toThrow("chunk failed")
    expect(isBootCapabilityRequested("integrations")).toBe(false)

    const retry = ensureBootCapability("integrations")
    expect(retry).not.toBe(first)
    expect(isBootCapabilityRequested("integrations")).toBe(true)
    markBootCapabilityReady("integrations")
    await expect(retry).resolves.toBeUndefined()
  })
})
