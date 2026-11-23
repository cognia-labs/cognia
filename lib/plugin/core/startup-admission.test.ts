import type { ActivationMark, StartupDecision } from "@cognia/logging/startup-policy"
import { admitPlugin, openActivation, type StartupAdmissionPort } from "./startup-admission"

jest.mock("@cognia/logging", () => ({
  loggers: { plugin: { warn: jest.fn() } },
}))

const NORMAL: StartupDecision = {
  bootId: "boot-1",
  revision: 1,
  mode: "normal",
  skipUserPlugins: false,
  plugins: [],
  replaysHeld: false,
}

describe("startup admission", () => {
  it("admits everything on a host without a startup policy", () => {
    expect(admitPlugin(null, { id: "fault", source: "marketplace" })).toEqual({
      admitted: true,
      isolate: false,
    })
  })

  it("admits every plugin in a normal boot", () => {
    for (const source of ["builtin", "local", "marketplace", "git", "dev"] as const) {
      expect(admitPlugin(NORMAL, { id: "p", source })).toEqual({ admitted: true, isolate: false })
    }
  })

  it("holds every plugin that is not built in when the boot holds user plugins", () => {
    const decision: StartupDecision = {
      ...NORMAL,
      mode: "safe",
      skipUserPlugins: true,
      skipUserPluginsReason: "safeBoot",
    }
    for (const source of ["local", "marketplace", "git", "dev"] as const) {
      expect(admitPlugin(decision, { id: "p", source })).toEqual({
        admitted: false,
        state: "userPluginsHeld",
        reasonCode: "recovery.user_plugins_held",
        skipReason: "safeBoot",
      })
    }
    expect(admitPlugin(decision, { id: "core", source: "builtin" })).toEqual({
      admitted: true,
      isolate: false,
    })
  })

  it("holds a plugin by its own hold, built-ins included, and that hold wins", () => {
    const decision: StartupDecision = {
      ...NORMAL,
      skipUserPlugins: true,
      skipUserPluginsReason: "oneShot",
      plugins: [
        { pluginId: "core", state: "quarantined", reasonCode: "recovery.operator" },
        { pluginId: "fault", state: "pendingQuarantine", reasonCode: "recovery.suspect" },
      ],
    }
    expect(admitPlugin(decision, { id: "core", source: "builtin" })).toEqual({
      admitted: false,
      state: "quarantined",
      reasonCode: "recovery.operator",
    })
    expect(admitPlugin(decision, { id: "fault", source: "marketplace" })).toEqual({
      admitted: false,
      state: "pendingQuarantine",
      reasonCode: "recovery.suspect",
    })
  })

  it("holds everything but built-ins under the minimal decision", () => {
    const minimal: StartupDecision = {
      ...NORMAL,
      bootId: "",
      mode: "minimal",
      skipUserPlugins: true,
      skipUserPluginsReason: "minimal",
      replaysHeld: true,
    }
    expect(admitPlugin(minimal, { id: "p", source: "local" })).toMatchObject({
      admitted: false,
      skipReason: "minimal",
    })
    expect(admitPlugin(minimal, { id: "core", source: "builtin" })).toMatchObject({
      admitted: true,
    })
  })

  it("asks a plugin with suspect history to activate alone", () => {
    const decision: StartupDecision = { ...NORMAL, isolate: ["fault"] }
    expect(admitPlugin(decision, { id: "fault", source: "local" })).toEqual({
      admitted: true,
      isolate: true,
    })
    expect(admitPlugin(decision, { id: "other", source: "local" })).toEqual({
      admitted: true,
      isolate: false,
    })
  })
})

describe("activation bracket", () => {
  const port = (decision: StartupDecision | null) => {
    const marks: ActivationMark[] = []
    const value: StartupAdmissionPort = {
      decision,
      mark: jest.fn(async (mark: ActivationMark) => {
        marks.push(mark)
      }),
      finish: jest.fn(async () => true),
    }
    return { value, marks }
  }

  it("files the started mark before returning and the finished mark once", async () => {
    const { value, marks } = port(NORMAL)
    const bracket = await openActivation(value, { id: "fault", version: "1.0.0" }, () => 7)
    expect(marks).toEqual([
      { bootId: "boot-1", pluginId: "fault", phase: "started", at: 7, version: "1.0.0" },
    ])
    await bracket.finish()
    await bracket.finish()
    expect(marks.map((mark) => mark.phase)).toEqual(["started", "finished"])
  })

  it("still lets the plugin run when a mark cannot be written", async () => {
    const { value } = port(NORMAL)
    ;(value.mark as jest.Mock).mockRejectedValue(new Error("disk full"))
    const bracket = await openActivation(value, { id: "fault" })
    await expect(bracket.finish()).resolves.toBeUndefined()
    const { loggers } = jest.requireMock("@cognia/logging") as {
      loggers: { plugin: { warn: jest.Mock } }
    }
    expect(loggers.plugin.warn).toHaveBeenCalledTimes(2)
  })

  it("files nothing without a port or for a boot no one claimed", async () => {
    await expect(openActivation(undefined, { id: "p" })).resolves.toBeDefined()
    for (const decision of [null, { ...NORMAL, bootId: "" }]) {
      const { value } = port(decision)
      const bracket = await openActivation(value, { id: "p" })
      await bracket.finish()
      expect(value.mark).not.toHaveBeenCalled()
    }
  })
})
