import type { PetOneShot, PetVisualState } from "@cognia/plugin-contract/types/pet/index"
import { resolveLive2dFigureGroups, resolveLive2dPlan } from "./state-mapping"
import type { Live2dCapabilities } from "./types"

const ALL_STATES: PetVisualState[] = [
  "idle",
  "thinking",
  "waiting",
  "review",
  "happy",
  "error",
  "sleeping",
  "greeting",
  "interacting",
]

const ALL_SHOTS: PetOneShot[] = ["wave", "happy", "petted", "tickle", "surprised", "love", "land"]

const RICH: Live2dCapabilities = {
  motionGroups: ["Idle", "Tap", "TapBody", "Tap@Body", "Flick", "TapHead", "Special", "Greeting"],
  expressionIds: ["happy", "sad", "angry", "sleepy", "f01", "f02", "f03"],
}

const EMPTY: Live2dCapabilities = { motionGroups: [], expressionIds: [] }

describe("resolveLive2dFigureGroups", () => {
  it("chooses authored movement groups by intent and preserves their original spelling", () => {
    expect(resolveLive2dFigureGroups(["Drag", "HELD", "fall-ing", "Run", "Walking"])).toEqual({
      held: "HELD",
      falling: "fall-ing",
      walking: "Walking",
    })
    expect(resolveLive2dFigureGroups(["Dragging", "Fall", "Walk"])).toEqual({
      held: "Dragging",
      falling: "Fall",
      walking: "Walk",
    })
  })

  it("never treats Idle, unrelated tap groups, or a landing as authored movement", () => {
    expect(resolveLive2dFigureGroups(["Idle", "TapBody", "Land"])).toEqual({
      held: undefined,
      falling: undefined,
      walking: undefined,
    })
  })
})

describe("resolveLive2dPlan — resting states", () => {
  it("uses author-provided semantic motions before an idle substitute", () => {
    const caps = {
      motionGroups: ["Idle", "Waiting", "Review", "Sleeping", "Thinking", "Searching"],
      expressionIds: [],
    }
    for (const state of ["waiting", "review", "sleeping", "thinking"] as const) {
      expect(resolveLive2dPlan(state, null, caps, false).motionGroup?.toLowerCase()).toBe(state)
    }
    expect(
      resolveLive2dPlan("thinking", null, caps, false, undefined, "searching").motionGroup
    ).toBe("Searching")
    expect(
      resolveLive2dPlan(
        "thinking",
        null,
        caps,
        false,
        { thinking: { motionGroup: "Review" } },
        "searching"
      ).motionGroup
    ).toBe("Review")
  })

  it("plays idle at idle priority", () => {
    const plan = resolveLive2dPlan("idle", null, RICH, false)
    expect(plan).toMatchObject({ motionGroup: "Idle", motionIndex: 0, priority: "idle" })
    expect(plan.parameterFallback).toBe(false)
  })

  it.each(["idle", "sleeping"] as PetVisualState[])("%s uses idle priority", (state) => {
    expect(resolveLive2dPlan(state, null, RICH, false).priority).toBe("idle")
  })

  it.each([
    "thinking",
    "waiting",
    "review",
    "happy",
    "error",
    "greeting",
    "interacting",
  ] as PetVisualState[])("%s uses normal priority", (state) => {
    expect(resolveLive2dPlan(state, null, RICH, false).priority).toBe("normal")
  })

  it("resolves expressions for happy / error / sleeping", () => {
    expect(resolveLive2dPlan("happy", null, RICH, false).expressionId).toBe("happy")
    expect(resolveLive2dPlan("error", null, RICH, false).expressionId).toBe("angry")
    expect(resolveLive2dPlan("sleeping", null, RICH, false).expressionId).toBe("sleepy")
  })

  it("falls back to f-series expression when named one is missing", () => {
    const caps: Live2dCapabilities = { motionGroups: ["Idle"], expressionIds: ["f02"] }
    expect(resolveLive2dPlan("error", null, caps, false).expressionId).toBe("f02")
  })

  it("omits expression when none of the candidates match", () => {
    const caps: Live2dCapabilities = { motionGroups: ["Idle"], expressionIds: ["unrelated"] }
    expect(resolveLive2dPlan("happy", null, caps, false).expressionId).toBeUndefined()
  })

  it("routes error to Flick when present", () => {
    expect(resolveLive2dPlan("error", null, RICH, false).motionGroup).toBe("Flick")
  })

  it("returns parameter fallback when no motion group matches", () => {
    for (const state of ALL_STATES) {
      const plan = resolveLive2dPlan(state, null, EMPTY, false)
      expect(plan.parameterFallback).toBe(true)
      expect(plan.motionGroup).toBeUndefined()
      expect(plan.motionIndex).toBeUndefined()
    }
  })
})

describe("resolveLive2dPlan — one-shots", () => {
  it("always uses force priority and the one-shot table", () => {
    for (const shot of ALL_SHOTS) {
      const plan = resolveLive2dPlan("idle", shot, RICH, false)
      expect(plan.priority).toBe("force")
    }
  })

  it("routes wave to Tap", () => {
    expect(resolveLive2dPlan("idle", "wave", RICH, false).motionGroup).toBe("Tap")
  })

  it("routes petted / happy one-shots to TapBody", () => {
    expect(resolveLive2dPlan("idle", "petted", RICH, false).motionGroup).toBe("TapBody")
    expect(resolveLive2dPlan("happy", "happy", RICH, false).motionGroup).toBe("TapBody")
  })

  it("prefers the model's belly action and falls back to a body tap", () => {
    const caps = { motionGroups: ["Tap@Belly", "TapBody"], expressionIds: ["smile"] }
    expect(resolveLive2dPlan("idle", "tickle", caps, false)).toMatchObject({
      motionGroup: "Tap@Belly",
      expressionId: "smile",
      priority: "force",
    })
    expect(resolveLive2dPlan("idle", "tickle", RICH, false).motionGroup).toBe("TapBody")
  })

  it("routes the landing impact to Flick with a surprised face", () => {
    const plan = resolveLive2dPlan("idle", "land", RICH, false)
    expect(plan.motionGroup).toBe("Flick")
    expect(plan.expressionId).toBe("f02")
  })

  it("one-shot overrides the resting state intent", () => {
    // state=sleeping would be idle priority, but the wave one-shot forces it.
    const plan = resolveLive2dPlan("sleeping", "wave", RICH, false)
    expect(plan.priority).toBe("force")
    expect(plan.motionGroup).toBe("Tap")
  })
})

describe("resolveLive2dPlan — tolerant matching", () => {
  it("matches Tap@Body against a model exposing tapbody (punctuation-insensitive)", () => {
    const caps: Live2dCapabilities = { motionGroups: ["tapbody"], expressionIds: [] }
    // greeting candidates: Tap, TapBody, Tap@Body, Idle — none literally "tapbody"
    // but TapBody canonicalizes to "tapbody".
    expect(resolveLive2dPlan("greeting", null, caps, false).motionGroup).toBe("tapbody")
  })

  it("matches case-insensitively", () => {
    const caps: Live2dCapabilities = { motionGroups: ["IDLE"], expressionIds: [] }
    expect(resolveLive2dPlan("idle", null, caps, false).motionGroup).toBe("IDLE")
  })

  it("prefers the first matching candidate in order", () => {
    const caps: Live2dCapabilities = { motionGroups: ["Idle", "TapBody"], expressionIds: [] }
    // happy order: TapBody, Tap@Body, Tap, Idle → TapBody wins over Idle.
    expect(resolveLive2dPlan("happy", null, caps, false).motionGroup).toBe("TapBody")
  })
})

describe("resolveLive2dPlan — reduced motion", () => {
  it("collapses to a still idle plan with no group or expression", () => {
    const plan = resolveLive2dPlan("happy", "love", RICH, true)
    expect(plan).toEqual({ priority: "idle", parameterFallback: false })
  })

  it("ignores one-shots and rich caps under reduced motion", () => {
    for (const shot of [...ALL_SHOTS, null]) {
      const plan = resolveLive2dPlan("error", shot as PetOneShot | null, RICH, true)
      expect(plan.motionGroup).toBeUndefined()
      expect(plan.expressionId).toBeUndefined()
    }
  })
})

describe("resolveLive2dPlan — per-model overrides", () => {
  it("an override entry fully governs its key (group + expression + index)", () => {
    const plan = resolveLive2dPlan("happy", null, RICH, false, {
      happy: { motionGroup: "Special", motionIndex: 2, expressionId: "sleepy" },
    })
    expect(plan).toEqual({
      priority: "normal",
      parameterFallback: false,
      motionGroup: "Special",
      motionIndex: 2,
      expressionId: "sleepy",
    })
  })

  it("keeps the priority rule (one-shots force, idle states idle)", () => {
    expect(
      resolveLive2dPlan("idle", "wave", RICH, false, {
        "shot:wave": { motionGroup: "Special" },
      }).priority
    ).toBe("force")
    expect(
      resolveLive2dPlan("sleeping", null, RICH, false, {
        sleeping: { motionGroup: "Special" },
      }).priority
    ).toBe("idle")
  })

  it("an unset motionIndex means random (left undefined for the hook)", () => {
    const plan = resolveLive2dPlan("idle", null, RICH, false, {
      idle: { motionGroup: "Special" },
    })
    expect(plan.motionGroup).toBe("Special")
    expect(plan.motionIndex).toBeUndefined()
  })

  it("an empty entry is the explicit engine default (no motion, no expression)", () => {
    const plan = resolveLive2dPlan("happy", null, RICH, false, { happy: {} })
    expect(plan).toEqual({ priority: "normal", parameterFallback: true })
  })

  it("a dangling motion group falls through to the convention tables", () => {
    const plan = resolveLive2dPlan("happy", null, RICH, false, {
      happy: { motionGroup: "Gone" },
    })
    // Convention: happy → TapBody + happy expression.
    expect(plan.motionGroup).toBe("TapBody")
    expect(plan.expressionId).toBe("happy")
  })

  it("an unavailable expression is dropped while the group still applies", () => {
    const plan = resolveLive2dPlan("idle", null, RICH, false, {
      idle: { motionGroup: "Special", expressionId: "gone" },
    })
    expect(plan.motionGroup).toBe("Special")
    expect(plan.expressionId).toBeUndefined()
  })

  it("one-shot keys are namespaced — a state override never hijacks the one-shot", () => {
    const overrides = { happy: { motionGroup: "Special" } }
    // The one-shot "happy" uses the "shot:happy" key → convention applies.
    const plan = resolveLive2dPlan("idle", "happy", RICH, false, overrides)
    expect(plan.motionGroup).toBe("TapBody")
    expect(plan.priority).toBe("force")
  })

  it("reduced motion still wins over overrides", () => {
    const plan = resolveLive2dPlan("happy", null, RICH, true, {
      happy: { motionGroup: "Special" },
    })
    expect(plan).toEqual({ priority: "idle", parameterFallback: false })
  })

  it.each([...ALL_STATES])("omitted overrides leave %s identical to the convention plan", (s) => {
    expect(resolveLive2dPlan(s, null, RICH, false, undefined)).toEqual(
      resolveLive2dPlan(s, null, RICH, false)
    )
  })
})
