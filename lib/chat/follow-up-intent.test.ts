import {
  effectiveFollowUpIntent,
  followUpChoiceOf,
  followUpDefaultOf,
  liveSteerBlockOf,
  otherFollowUpIntent,
} from "./follow-up-intent"

describe("followUpDefaultOf", () => {
  it("steers unless the person chose to queue", () => {
    expect(followUpDefaultOf(undefined)).toBe("steer")
    expect(followUpDefaultOf({})).toBe("steer")
    expect(followUpDefaultOf({ followUpDefault: "steer" })).toBe("steer")
    expect(followUpDefaultOf({ followUpDefault: "queue" })).toBe("queue")
  })

  it("reads an unknown stored value as the default", () => {
    expect(followUpDefaultOf({ followUpDefault: "later" as never })).toBe("steer")
  })
})

describe("otherFollowUpIntent", () => {
  it("swaps the two intents", () => {
    expect(otherFollowUpIntent("steer")).toBe("queue")
    expect(otherFollowUpIntent("queue")).toBe("steer")
  })
})

describe("liveSteerBlockOf", () => {
  it("allows a live steer when nothing blocks it", () => {
    expect(liveSteerBlockOf({})).toBeNull()
    expect(liveSteerBlockOf({ hostTakesSteer: true })).toBeNull()
  })

  it("names why the running turn takes no live input", () => {
    expect(liveSteerBlockOf({ hostTakesSteer: false, room: true })).toBe("host")
    expect(liveSteerBlockOf({ room: true })).toBe("runtime")
    expect(liveSteerBlockOf({ fusionTurn: true, turnQueued: true })).toBe("fusion")
    expect(liveSteerBlockOf({ turnQueued: true })).toBe("notStarted")
  })
})

describe("followUpChoiceOf", () => {
  it("offers the default on Enter and the other intent on the alternate key", () => {
    expect(followUpChoiceOf("steer", null)).toEqual({
      primary: "steer",
      alternate: "queue",
      steerBlock: null,
    })
    expect(followUpChoiceOf("queue", null)).toEqual({
      primary: "queue",
      alternate: "steer",
      steerBlock: null,
    })
  })

  it("falls to queue for both keys when steering is unavailable", () => {
    expect(followUpChoiceOf("steer", "fusion")).toEqual({
      primary: "queue",
      alternate: "queue",
      steerBlock: "fusion",
    })
  })
})

describe("effectiveFollowUpIntent", () => {
  it("keeps the requested intent unless steering is known unavailable", () => {
    expect(effectiveFollowUpIntent("steer", null)).toBe("steer")
    expect(effectiveFollowUpIntent("queue", null)).toBe("queue")
    expect(effectiveFollowUpIntent("steer", "notStarted")).toBe("queue")
  })
})
