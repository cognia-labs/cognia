import { generateBones } from "@/lib/pet/bones/generate"
import { MAX_PET_DND_MS } from "@/lib/pet/dnd"
import { isPetRemoteSnapshot, parsePetDndSetRequest, type PetRemoteSnapshot } from "./types"

const snapshot: PetRemoteSnapshot = {
  availability: { available: true },
  figure: { visible: true, bones: generateBones("acct") },
  dndUntil: null,
  hostTime: 10,
}

describe("parsePetDndSetRequest", () => {
  it("accepts an end and a start of a valid length", () => {
    expect(parsePetDndSetRequest({ action: "end" })).toEqual({ action: "end" })
    expect(parsePetDndSetRequest({ action: "start", durationMs: 60_000 })).toEqual({
      action: "start",
      durationMs: 60_000,
    })
  })

  it("refuses an unknown action or a length outside the cap", () => {
    expect(() => parsePetDndSetRequest({ action: "toggle" })).toThrow(/action/)
    expect(() => parsePetDndSetRequest({ action: "start" })).toThrow(/durationMs/)
    expect(() => parsePetDndSetRequest({ action: "start", durationMs: 0 })).toThrow(/durationMs/)
    expect(() =>
      parsePetDndSetRequest({ action: "start", durationMs: MAX_PET_DND_MS + 1 })
    ).toThrow(/durationMs/)
  })
})

describe("isPetRemoteSnapshot", () => {
  it("accepts a full snapshot and a headless one", () => {
    expect(isPetRemoteSnapshot(snapshot)).toBe(true)
    expect(
      isPetRemoteSnapshot({
        availability: { available: false, reason: "headless-host" },
        figure: null,
        dndUntil: null,
        hostTime: 1,
      })
    ).toBe(true)
  })

  it("refuses malformed answers", () => {
    expect(isPetRemoteSnapshot(null)).toBe(false)
    expect(isPetRemoteSnapshot({ ...snapshot, hostTime: -1 })).toBe(false)
    expect(isPetRemoteSnapshot({ ...snapshot, dndUntil: "soon" })).toBe(false)
    expect(isPetRemoteSnapshot({ ...snapshot, availability: { available: false } })).toBe(false)
    expect(
      isPetRemoteSnapshot({ ...snapshot, figure: { visible: true, bones: { species: "cat" } } })
    ).toBe(false)
  })

  it("refuses the nurture-era snapshot shape", () => {
    expect(
      isPetRemoteSnapshot({
        availability: { available: true },
        summary: null,
        presentation: null,
        hostTime: 1,
      })
    ).toBe(false)
  })
})
