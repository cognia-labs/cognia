import { holdEverything, isStartupDecision, type StartupDecision } from "./startup-policy"

const DECISION: StartupDecision = {
  bootId: "boot-1",
  revision: 3,
  mode: "normal",
  skipUserPlugins: false,
  plugins: [{ pluginId: "fault", state: "pendingQuarantine", reasonCode: "recovery.suspect" }],
  replaysHeld: false,
}

describe("startup decision guard", () => {
  it("accepts the shape the native side serializes", () => {
    expect(isStartupDecision(DECISION)).toBe(true)
    expect(
      isStartupDecision({
        ...DECISION,
        mode: "minimal",
        skipUserPlugins: true,
        skipUserPluginsReason: "minimal",
        replaysHeld: true,
        unreadable: { kind: "wrongOwner", fileUid: 0, expectedUid: 501 },
      })
    ).toBe(true)
    expect(isStartupDecision({ ...DECISION, isolate: ["fault"] })).toBe(true)
  })

  it("accepts a decision no boot has claimed yet", () => {
    expect(isStartupDecision({ ...DECISION, bootId: "" })).toBe(true)
  })

  it.each([
    ["null", null],
    ["a string", "normal"],
    ["an unknown mode", { ...DECISION, mode: "recovery" }],
    ["a missing replay flag", { ...DECISION, replaysHeld: undefined }],
    ["plugins that are not a list", { ...DECISION, plugins: {} }],
    ["an isolate list that is not a list", { ...DECISION, isolate: "fault" }],
    ["an isolate entry that is not an id", { ...DECISION, isolate: [""] }],
    [
      "a held plugin with no id",
      { ...DECISION, plugins: [{ state: "skipOnce", reasonCode: "r" }] },
    ],
    [
      "a held plugin in an unknown state",
      { ...DECISION, plugins: [{ pluginId: "fault", state: "maybe", reasonCode: "r" }] },
    ],
  ])("refuses %s", (_label, value) => {
    expect(isStartupDecision(value)).toBe(false)
  })
})

describe("hold everything", () => {
  it("holds every user plugin and every replay and is never claimed", () => {
    const decision = holdEverything()
    expect(isStartupDecision(decision)).toBe(true)
    expect(decision).toMatchObject({
      bootId: "",
      mode: "minimal",
      skipUserPlugins: true,
      skipUserPluginsReason: "minimal",
      replaysHeld: true,
      plugins: [],
    })
  })
})
