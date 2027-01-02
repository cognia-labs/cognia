import en from "@/i18n/messages/en/settings/pet.json"
import zh from "@/i18n/messages/zh-CN/settings/pet.json"
import {
  ALL_MAPPING_ROWS,
  ONE_SHOT_KEYS,
  STATE_KEYS,
  mappingKeyForOneShot,
  mappingKeyForState,
  overrideKeyFor,
} from "./state-keys"

describe("state-keys", () => {
  it.each([en, zh])("localizes every authorable state and one-shot", (messages) => {
    for (const state of STATE_KEYS) {
      expect(messages.live2d.stateLabels).toHaveProperty(state, expect.stringMatching(/\S/))
    }
    for (const shot of ONE_SHOT_KEYS) {
      expect(messages.live2d.oneShotLabels).toHaveProperty(shot, expect.stringMatching(/\S/))
    }
  })

  it("covers all 9 states and 7 one-shots", () => {
    expect(STATE_KEYS).toHaveLength(9)
    expect(ONE_SHOT_KEYS).toHaveLength(7)
    expect(ALL_MAPPING_ROWS).toHaveLength(16)
    expect(ONE_SHOT_KEYS).toContain("tickle")
    expect(ONE_SHOT_KEYS).toContain("land")
  })

  it("namespaces one-shots so 'happy' never collides with the state", () => {
    const keys = ALL_MAPPING_ROWS.map((r) => r.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(mappingKeyForState("happy")).toBe("happy")
    expect(mappingKeyForOneShot("happy")).toBe("shot:happy")
  })

  it("overrideKeyFor prefers the active one-shot", () => {
    expect(overrideKeyFor("idle", null)).toBe("idle")
    expect(overrideKeyFor("idle", "wave")).toBe("shot:wave")
    expect(overrideKeyFor("happy", "happy")).toBe("shot:happy")
  })

  it("rows carry the raw id for label lookup", () => {
    const shot = ALL_MAPPING_ROWS.find((r) => r.key === "shot:land")
    expect(shot).toEqual({ key: "shot:land", kind: "oneShot", id: "land" })
  })
})
