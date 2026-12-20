import {
  DEFAULT_PET_FOCUS_MS,
  focusUntilOf,
  isPetFocusing,
  isValidPetFocusDuration,
  MAX_PET_FOCUS_MS,
  PET_FOCUS_PRESETS,
} from "./focus"
import { createDefaultProfile } from "@/lib/pet/defaults"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"

const T0 = Date.parse("2026-12-04T09:00:00.000Z")
const withFocus = (focusUntil: string | null | undefined): PetProfile =>
  ({ ...createDefaultProfile("acct", T0), focusUntil }) as PetProfile

describe("focusUntilOf", () => {
  it("reads the host-side end time and ignores absent or malformed values", () => {
    expect(focusUntilOf(withFocus(new Date(T0).toISOString()))).toBe(T0)
    expect(focusUntilOf(withFocus(null))).toBeNull()
    expect(focusUntilOf(withFocus(undefined))).toBeNull()
    expect(focusUntilOf(withFocus("soon"))).toBeNull()
    expect(focusUntilOf(createDefaultProfile("acct", T0))).toBeNull()
    expect(focusUntilOf(undefined)).toBeNull()
  })
})

describe("isPetFocusing", () => {
  it("is true strictly before the recorded end, so focus ends on its own", () => {
    const profile = withFocus(new Date(T0 + 1000).toISOString())
    expect(isPetFocusing(profile, T0)).toBe(true)
    expect(isPetFocusing(profile, T0 + 999)).toBe(true)
    expect(isPetFocusing(profile, T0 + 1000)).toBe(false)
    expect(isPetFocusing(withFocus(null), T0)).toBe(false)
  })
})

describe("isValidPetFocusDuration", () => {
  it("accepts positive lengths up to the cap", () => {
    expect(isValidPetFocusDuration(1)).toBe(true)
    expect(isValidPetFocusDuration(MAX_PET_FOCUS_MS)).toBe(true)
    expect(isValidPetFocusDuration(MAX_PET_FOCUS_MS + 1)).toBe(false)
    expect(isValidPetFocusDuration(0)).toBe(false)
    expect(isValidPetFocusDuration(-1)).toBe(false)
    expect(isValidPetFocusDuration(Number.NaN)).toBe(false)
    expect(isValidPetFocusDuration(Number.POSITIVE_INFINITY)).toBe(false)
  })

  it("covers the default and every preset", () => {
    expect(isValidPetFocusDuration(DEFAULT_PET_FOCUS_MS)).toBe(true)
    for (const preset of PET_FOCUS_PRESETS) expect(isValidPetFocusDuration(preset.ms)).toBe(true)
  })
})
