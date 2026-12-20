import {
  DEFAULT_PET_DND_MS,
  isPetDndActive,
  isValidPetDndDuration,
  MAX_PET_DND_MS,
  PET_DND_PRESETS,
} from "./dnd"

describe("pet do not disturb", () => {
  it("is active strictly before its end", () => {
    expect(isPetDndActive(1_000, 999)).toBe(true)
    expect(isPetDndActive(1_000, 1_000)).toBe(false)
    expect(isPetDndActive(null, 0)).toBe(false)
    expect(isPetDndActive(undefined, 0)).toBe(false)
    expect(isPetDndActive(Number.NaN, 0)).toBe(false)
  })

  it("accepts only positive lengths up to the cap", () => {
    expect(isValidPetDndDuration(DEFAULT_PET_DND_MS)).toBe(true)
    expect(isValidPetDndDuration(MAX_PET_DND_MS)).toBe(true)
    expect(isValidPetDndDuration(MAX_PET_DND_MS + 1)).toBe(false)
    expect(isValidPetDndDuration(0)).toBe(false)
    expect(isValidPetDndDuration(Number.POSITIVE_INFINITY)).toBe(false)
  })

  it("keeps the presets valid and ordered", () => {
    const lengths = PET_DND_PRESETS.map((preset) => preset.ms)
    expect([...lengths].sort((a, b) => a - b)).toEqual(lengths)
    expect(lengths.every(isValidPetDndDuration)).toBe(true)
  })
})
