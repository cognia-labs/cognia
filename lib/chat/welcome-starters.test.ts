import {
  orderWelcomeStarters,
  settingReadsOff,
  splitWelcomeStarters,
  welcomeStarterFits,
  WELCOME_STARTERS_SHOWN,
  type WelcomeStarterCandidate,
} from "./welcome-starters"

const builtIn = (value: string, order: number, context: "workspace" | "general") =>
  ({ value, order, context, builtIn: true }) satisfies WelcomeStarterCandidate<string>

const contributed = (
  value: string,
  order: number,
  context: WelcomeStarterCandidate<string>["context"]
) => ({ value, order, context, builtIn: false }) satisfies WelcomeStarterCandidate<string>

const BUILT_INS = [
  builtIn("explore", 10, "workspace"),
  builtIn("review", 20, "workspace"),
  builtIn("draft", 30, "workspace"),
  builtIn("tests", 40, "workspace"),
  builtIn("write", 10, "general"),
  builtIn("organize", 20, "general"),
  builtIn("research", 30, "general"),
  builtIn("plan", 40, "general"),
]

describe("welcomeStarterFits", () => {
  it.each([
    ["workspace", true, true],
    ["workspace", false, false],
    ["general", true, false],
    ["general", false, true],
    ["any", true, true],
    ["any", false, true],
  ] as const)("a %s starter with a working directory %s fits: %s", (context, workspace, fits) => {
    expect(welcomeStarterFits(context, workspace)).toBe(fits)
  })
})

describe("orderWelcomeStarters", () => {
  it("keeps only the context's built-in set when no module adds one", () => {
    expect(orderWelcomeStarters(BUILT_INS, true)).toEqual(["explore", "review", "draft", "tests"])
    expect(orderWelcomeStarters(BUILT_INS, false)).toEqual([
      "write",
      "organize",
      "research",
      "plan",
    ])
  })

  it("sorts a contribution between the built-in starters by its order, in each context it fits", () => {
    const candidates = [...BUILT_INS, contributed("tool", 35, "any")]
    expect(orderWelcomeStarters(candidates, true)).toEqual([
      "explore",
      "review",
      "draft",
      "tool",
      "tests",
    ])
    expect(orderWelcomeStarters(candidates, false)).toEqual([
      "write",
      "organize",
      "research",
      "tool",
      "plan",
    ])
  })

  it("leaves out a contribution for the other context", () => {
    const candidates = [
      ...BUILT_INS,
      contributed("split", 5, "workspace"),
      contributed("letter", 5, "general"),
    ]
    expect(orderWelcomeStarters(candidates, true)[0]).toBe("split")
    expect(orderWelcomeStarters(candidates, true)).not.toContain("letter")
    expect(orderWelcomeStarters(candidates, false)[0]).toBe("letter")
    expect(orderWelcomeStarters(candidates, false)).not.toContain("split")
  })

  it("puts a built-in starter first on a tie, then contributions as listed", () => {
    const candidates = [
      contributed("second", 20, "any"),
      contributed("third", 20, "any"),
      ...BUILT_INS,
    ]
    expect(orderWelcomeStarters(candidates, true)).toEqual([
      "explore",
      "review",
      "second",
      "third",
      "draft",
      "tests",
    ])
  })
})

describe("settings", () => {
  it("reads a dotted path as off only when it is false", () => {
    const settings = { artifacts: { agentAuthoring: false, autoCreate: true }, plain: false }
    expect(settingReadsOff(settings, "artifacts.agentAuthoring")).toBe(true)
    expect(settingReadsOff(settings, "plain")).toBe(true)
    expect(settingReadsOff(settings, "artifacts.autoCreate")).toBe(false)
    expect(settingReadsOff(settings, "artifacts.missing")).toBe(false)
    expect(settingReadsOff(settings, "missing.deeper")).toBe(false)
    expect(settingReadsOff({ artifacts: null }, "artifacts.agentAuthoring")).toBe(false)
    expect(settingReadsOff(null, "artifacts.agentAuthoring")).toBe(false)
  })

  it("leaves out a starter while its setting is off, and only that one", () => {
    const candidates = [
      ...BUILT_INS,
      { ...contributed("tool", 35, "any"), setting: "artifacts.agentAuthoring" },
      { ...contributed("chart", 36, "any"), setting: "charts.enabled" },
    ]
    expect(orderWelcomeStarters(candidates, true, ["artifacts.agentAuthoring"])).toEqual([
      "explore",
      "review",
      "draft",
      "chart",
      "tests",
    ])
    expect(orderWelcomeStarters(candidates, true)).toContain("tool")
  })
})

describe("splitWelcomeStarters", () => {
  it("shows the first four and keeps the rest for More suggestions", () => {
    expect(WELCOME_STARTERS_SHOWN).toBe(4)
    expect(splitWelcomeStarters(["a", "b", "c", "d", "e", "f"])).toEqual({
      shown: ["a", "b", "c", "d"],
      more: ["e", "f"],
    })
  })

  it("has nothing for More suggestions at four or fewer", () => {
    expect(splitWelcomeStarters(["a", "b", "c", "d"])).toEqual({
      shown: ["a", "b", "c", "d"],
      more: [],
    })
    expect(splitWelcomeStarters([])).toEqual({ shown: [], more: [] })
  })
})
