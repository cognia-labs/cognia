import type { StartupDecision } from "@cognia/logging/startup-policy"

import {
  HOST_STARTUP_STATUS_COMMAND,
  HostStartupUnavailableError,
  hostStartupConditions,
  parseHostStartupStatus,
  readHostStartupStatus,
  type HostStartupStatus,
} from "./host-startup-status"

const decision = (over: Partial<StartupDecision> = {}): StartupDecision => ({
  bootId: "",
  revision: 2,
  mode: "normal",
  skipUserPlugins: false,
  plugins: [],
  replaysHeld: false,
  ...over,
})

/** The wire answer of `crates/cognia-companion/src/host_startup.rs`. */
const wire = (over: Record<string, unknown> = {}) => ({
  revision: 2,
  untrusted: false,
  current: decision({
    plugins: [{ pluginId: "fault", state: "quarantined", reasonCode: "recovery.quarantined" }],
  }),
  next: decision(),
  plugins: {
    fault: {
      state: "quarantined",
      setAt: 1,
      entry: "socket",
      reasonCode: "recovery.quarantined",
      version: "1.2.0",
    },
  },
  brain: { parked: false, heldPlugins: 1, heldReplays: 0 },
  ...over,
})

const status = (over: Partial<HostStartupStatus> = {}): HostStartupStatus => ({
  revision: 2,
  untrusted: false,
  current: decision(),
  next: decision(),
  plugins: {},
  ...over,
})

describe("parseHostStartupStatus", () => {
  it("reads the Host's answer, with and without the parts a Host may omit", () => {
    expect(parseHostStartupStatus(wire())).toMatchObject({
      revision: 2,
      plugins: { fault: { state: "quarantined", version: "1.2.0" } },
      brain: { parked: false, heldPlugins: 1 },
    })
    const desktop = parseHostStartupStatus(wire({ current: undefined, brain: undefined }))
    expect(desktop?.current).toBeUndefined()
    expect(desktop?.brain).toBeUndefined()
  })

  it("refuses an answer it cannot trust", () => {
    expect(parseHostStartupStatus(null)).toBeNull()
    expect(parseHostStartupStatus(wire({ next: { mode: "normal" } }))).toBeNull()
    expect(
      parseHostStartupStatus(wire({ plugins: { fault: { state: "gone", setAt: 1 } } }))
    ).toBeNull()
    expect(
      parseHostStartupStatus(wire({ brain: { parked: true, parkedReason: "tired" } }))
    ).toBeNull()
  })
})

describe("readHostStartupStatus", () => {
  it("asks the Host's read-only command with no arguments", async () => {
    const call = jest.fn().mockResolvedValue(wire())
    await expect(readHostStartupStatus({ call })).resolves.toMatchObject({ revision: 2 })
    expect(call).toHaveBeenCalledWith(HOST_STARTUP_STATUS_COMMAND, {})
  })

  it.each([
    ["unknown_command", "outdated"],
    ["startup_policy_unavailable", "noPolicy"],
  ])("says why when the Host answers %s", async (code, reason) => {
    const call = jest.fn().mockRejectedValue(Object.assign(new Error(code), { code }))
    const error = await readHostStartupStatus({ call }).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(HostStartupUnavailableError)
    expect((error as HostStartupUnavailableError).reason).toBe(reason)
  })

  it("calls a malformed answer unavailable and passes a transport failure on", async () => {
    await expect(
      readHostStartupStatus({ call: jest.fn().mockResolvedValue({ revision: "x" }) })
    ).rejects.toMatchObject({ reason: "malformed" })
    const offline = Object.assign(new Error("offline"), { code: "network" })
    await expect(
      readHostStartupStatus({ call: jest.fn().mockRejectedValue(offline) })
    ).rejects.toBe(offline)
  })
})

describe("hostStartupConditions", () => {
  it("is empty for a normal start", () => {
    expect(hostStartupConditions(status())).toEqual([])
    expect(hostStartupConditions(status({ current: undefined }))).toEqual([])
  })

  it("names safe boot this start, or only at the next", () => {
    expect(
      hostStartupConditions(
        status({ current: decision({ mode: "safe" }), next: decision({ mode: "safe" }) })
      )
    ).toEqual(["safeBoot"])
    expect(hostStartupConditions(status({ next: decision({ mode: "safe" }) }))).toEqual([
      "safeBootNext",
    ])
  })

  it("names a one-shot skip of user plugins", () => {
    expect(
      hostStartupConditions(
        status({ current: decision({ skipUserPlugins: true, skipUserPluginsReason: "oneShot" }) })
      )
    ).toEqual(["userPluginsHeld"])
  })

  it("puts an untrusted file and a parked Brain first, and says untrusted once", () => {
    expect(
      hostStartupConditions(
        status({
          untrusted: true,
          current: decision({ mode: "minimal", skipUserPlugins: true }),
          next: decision({ mode: "minimal" }),
          brain: { parked: true, parkedReason: "safeBootFailed", heldPlugins: 0, heldReplays: 0 },
        })
      )
    ).toEqual(["untrusted", "brainParked"])
    expect(
      hostStartupConditions(
        status({
          current: undefined,
          next: decision({ mode: "safe" }),
          brain: { parked: true, parkedReason: "safeBootFailed", heldPlugins: 0, heldReplays: 0 },
        })
      )
    ).toEqual(["brainParked", "safeBoot"])
  })
})
