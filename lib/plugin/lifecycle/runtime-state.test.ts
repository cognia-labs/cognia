import {
  deferPluginTask,
  detachedSkillAttachments,
  detachPluginRuntimeWork,
  hasDetachedPluginSchedules,
  isPluginRuntimeDetached,
  quiesceRuntime,
  releasePluginRuntimeWork,
  restoreRuntimeState,
  runtimeResumeStateOf,
  waitForPluginReattachment,
  type RuntimeStateOwner,
} from "./runtime-state"

function owner(): RuntimeStateOwner & { calls: string[] } {
  const calls: string[] = []
  const record = (name: string) => async (id: string) => void calls.push(`${name}:${id}`)
  return {
    calls,
    enablePlugin: jest.fn(record("enable")),
    disablePlugin: jest.fn(record("disable")),
    suspendPlugin: jest.fn(record("suspend")),
    loadPlugin: jest.fn(record("load")),
    unloadPlugin: jest.fn(record("unload")),
  }
}

describe("managed plugin boot", () => {
  it("notifies once per completed boot and never on subscription, shutdown or unrelated changes", async () => {
    await jest.isolateModulesAsync(async () => {
      const {
        isPluginRuntimeStarting,
        setHeadlessPluginRuntimeReady,
        subscribePluginRuntimeReady,
      } = await import("./runtime-state")
      const { markBootCapabilityReady } = await import("@/lib/boot/capabilities")
      expect(isPluginRuntimeStarting()).toBe(false)
      setHeadlessPluginRuntimeReady(false)
      expect(isPluginRuntimeStarting()).toBe(true)
      const ready = jest.fn()
      const stop = subscribePluginRuntimeReady(ready)
      markBootCapabilityReady("core-chat")
      expect(ready).not.toHaveBeenCalled()
      setHeadlessPluginRuntimeReady(true)
      setHeadlessPluginRuntimeReady(true)
      markBootCapabilityReady("desktop-tools")
      expect(isPluginRuntimeStarting()).toBe(false)
      expect(ready).toHaveBeenCalledTimes(1)
      const later = jest.fn()
      const stopLater = subscribePluginRuntimeReady(later)
      setHeadlessPluginRuntimeReady(false)
      expect(later).not.toHaveBeenCalled()
      stop()
      setHeadlessPluginRuntimeReady(true)
      expect(ready).toHaveBeenCalledTimes(1)
      expect(later).toHaveBeenCalledTimes(1)
      stopLater()
    })
  })
})

describe("temporary plugin stops", () => {
  it("releases the original dispatch wait after repeated detach and lets a caller abort independently", async () => {
    const scope = { isActive: () => true }
    const first = new AbortController()
    const second = new AbortController()
    expect(waitForPluginReattachment("handoff", first.signal)).toBeUndefined()
    detachPluginRuntimeWork("handoff", scope, true)
    const cancelled = waitForPluginReattachment("handoff", first.signal)
    const released = waitForPluginReattachment("handoff", second.signal)
    detachPluginRuntimeWork("handoff", scope, true)
    first.abort()
    await expect(cancelled).resolves.toBeUndefined()
    expect(isPluginRuntimeDetached("handoff")).toBe(true)
    releasePluginRuntimeWork("handoff")
    await expect(released).resolves.toBeUndefined()
  })

  it("preserves pending task identities and schedule ownership through nested stops", () => {
    const scope = { isActive: () => true }
    const attachments = new Map([["character", new Set(["old"])]])
    detachPluginRuntimeWork("repeat", scope, true, attachments)
    const wake = { id: "first", createdAt: new Date(19), nextRunAt: new Date(200) }
    expect(deferPluginTask("repeat", "first", wake)).toBe(true)
    detachPluginRuntimeWork("repeat", scope, false)
    expect(detachedSkillAttachments("repeat")).toEqual(attachments)
    expect(hasDetachedPluginSchedules("repeat")).toBe(true)
    expect(deferPluginTask("repeat", "first")).toBe(true)
    expect(deferPluginTask("repeat", "second")).toBe(true)
    expect(releasePluginRuntimeWork("repeat")).toEqual(
      new Map([
        ["first", wake],
        ["second", undefined],
      ])
    )
    expect(isPluginRuntimeDetached("repeat")).toBe(false)
    expect(detachedSkillAttachments("repeat")).toBeUndefined()
    expect(deferPluginTask("repeat", "third")).toBe(false)
  })

  it("discards a previous database's hold even when the plugin and task ids match", () => {
    let active = true
    detachPluginRuntimeWork("switch", { isActive: () => active }, true)
    expect(deferPluginTask("switch", "same")).toBe(true)
    active = false
    expect(deferPluginTask("switch", "same")).toBe(false)
    expect(releasePluginRuntimeWork("switch")).toBeUndefined()
    detachPluginRuntimeWork("switch", { isActive: () => true }, false)
    expect(hasDetachedPluginSchedules("switch")).toBe(false)
    expect(releasePluginRuntimeWork("switch")).toEqual(new Map())
  })
})

describe("runtimeResumeStateOf", () => {
  it.each([
    ["enabled", "enabled"],
    ["enabling", "enabled"],
    ["suspended", "suspended"],
    ["loaded", "loaded"],
    ["loading", "loaded"],
    ["installed", "stopped"],
    ["disabled", "stopped"],
    ["error", "stopped"],
    [undefined, "stopped"],
  ])("classifies %s as %s", (status, expected) => {
    expect(runtimeResumeStateOf(status)).toBe(expected)
  })
})

describe("quiesceRuntime", () => {
  it("disables and unloads an active or suspended plugin", async () => {
    for (const state of ["enabled", "suspended"] as const) {
      const o = owner()
      await quiesceRuntime(o, "p", state, "update")
      expect(o.calls).toEqual(["disable:p", "unload:p"])
      expect(o.disablePlugin).toHaveBeenCalledWith("p", "update", { temporary: true })
      expect(o.unloadPlugin).toHaveBeenCalledWith("p", { temporary: true })
    }
  })

  it("only unloads a loaded plugin and leaves a stopped one alone", async () => {
    const loaded = owner()
    await quiesceRuntime(loaded, "p", "loaded", "update")
    expect(loaded.calls).toEqual(["unload:p"])
    expect(loaded.unloadPlugin).toHaveBeenCalledWith("p", { temporary: true })
    const stopped = owner()
    await quiesceRuntime(stopped, "p", "stopped", "update")
    expect(stopped.calls).toEqual([])
  })
})

describe("restoreRuntimeState", () => {
  it.each([
    ["enabled", ["enable:p"]],
    ["suspended", ["enable:p", "suspend:p"]],
    ["loaded", ["load:p"]],
    ["stopped", []],
  ] as const)("returns a stopped plugin to %s and nothing more", async (state, calls) => {
    const o = owner()
    await restoreRuntimeState(o, "p", state, "update")
    expect(o.calls).toEqual(calls)
  })

  it("refuses a parked runtime even if the enable request resolved", async () => {
    const o = { ...owner(), getPlugin: () => ({ status: "installed" }) }
    await expect(restoreRuntimeState(o, "p", "enabled", "rollback")).rejects.toThrow(/enabled/)
  })

  it("propagates a failed activation to the caller", async () => {
    const o = owner()
    ;(o.enablePlugin as jest.Mock).mockRejectedValueOnce(new Error("boom"))
    await expect(restoreRuntimeState(o, "p", "enabled", "update")).rejects.toThrow("boom")
  })
})
