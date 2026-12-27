import { ResyncCoordinator, createResyncNotice, isResyncNotice } from "./resync-coordinator"

describe("ResyncCoordinator", () => {
  it("resolves each affected domain once", async () => {
    const coordinator = new ResyncCoordinator()
    const sync = jest.fn(async () => {})
    coordinator.register("claude", sync)

    await coordinator.resolve(["claude", "claude"])

    expect(sync).toHaveBeenCalledTimes(1)
    expect(coordinator.hasResolverForEvent("claude://message")).toBe(true)
  })

  it("uses a wildcard authoritative snapshot resolver", async () => {
    const coordinator = new ResyncCoordinator()
    const syncAll = jest.fn(async () => {})
    coordinator.register("*", syncAll)

    await coordinator.resolve(["claude", "workflow"])

    expect(syncAll).toHaveBeenCalledTimes(1)
    expect(coordinator.hasResolverForEvent("plugin:changed")).toBe(true)
  })

  it("rejects domains that cannot be recovered", async () => {
    const coordinator = new ResyncCoordinator()
    coordinator.register("claude", async () => {})
    await expect(coordinator.resolve(["unknown"])).rejects.toThrow(
      "no authoritative resolver for 'unknown'"
    )
  })

  it("settles a resync that arrives before any resolver is installed", async () => {
    // The bootstrap that installs resolvers reads the full snapshot itself, so
    // nothing derived from the event stream exists yet for a resync to fix.
    const coordinator = new ResyncCoordinator()
    await expect(coordinator.resolve(["*"])).resolves.toBeUndefined()
    await expect(coordinator.resolve(["claude"])).resolves.toBeUndefined()
  })

  it("answers a full gap with every named resolver when no table mirror exists (S01)", async () => {
    const coordinator = new ResyncCoordinator()
    const hostState = jest.fn(async () => {})
    const jobs = jest.fn(async () => {})
    coordinator.register("host-state", hostState)
    coordinator.register("jobs", jobs, { optional: true })

    await coordinator.resolve(["*"])

    expect(hostState).toHaveBeenCalledTimes(1)
    expect(jobs).toHaveBeenCalledTimes(1)
  })

  it("runs the named resolvers beside the wildcard on a full gap (S03)", async () => {
    const coordinator = new ResyncCoordinator()
    const tables = jest.fn(async () => {})
    const hostState = jest.fn(async () => {})
    coordinator.register("*", tables)
    coordinator.register("host-state", hostState)

    await coordinator.resolve([])

    expect(tables).toHaveBeenCalledTimes(1)
    expect(hostState).toHaveBeenCalledTimes(1)
  })

  it("keeps another Host's resolver out of a management channel's gap (S01)", async () => {
    const driven = { host: "a" }
    const managed = { host: "b" }
    const coordinator = new ResyncCoordinator()
    const hostState = jest.fn(async () => {
      throw new Error("host a is asleep")
    })
    coordinator.register("host-state", hostState, { owner: driven })

    await expect(coordinator.resolve(["*"], managed)).resolves.toBeUndefined()
    expect(hostState).not.toHaveBeenCalled()
    await expect(coordinator.resolve(["*"], driven)).rejects.toThrow("host a is asleep")
  })

  it("does not hold the stream for a reader that keeps its own cursor", async () => {
    const failed = jest.fn()
    const coordinator = new ResyncCoordinator(failed)
    const error = new Error("list unavailable")
    coordinator.register("notification", () => Promise.reject(error), { optional: true })

    await expect(coordinator.resolve(["*"])).resolves.toBeUndefined()
    // Nothing required is installed yet, so an unowned domain asks nothing.
    await expect(coordinator.resolve(["claude"])).resolves.toBeUndefined()
    expect(failed).toHaveBeenCalledWith("notification", error)

    coordinator.register("*", () => Promise.reject(new Error("host unreachable")))
    await expect(coordinator.resolve(["*"])).rejects.toThrow("host unreachable")
  })

  it("unregisters only the matching resolver", async () => {
    const coordinator = new ResyncCoordinator()
    coordinator.register("claude", async () => {})
    const remove = coordinator.register("sync", async () => {})
    remove()
    await expect(coordinator.resolve(["sync"])).rejects.toThrow()
  })
})

describe("resync notice", () => {
  it("is told apart from any business payload", () => {
    expect(isResyncNotice(createResyncNotice(["*"]))).toBe(true)
    expect(isResyncNotice({ table: "sessions" })).toBe(false)
    expect(isResyncNotice(null)).toBe(false)
    expect(isResyncNotice("resync_required")).toBe(false)
  })
})
