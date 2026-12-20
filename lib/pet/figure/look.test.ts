import type { AppSettings } from "@cognia/agent-config-types"
import { generateBones } from "@/lib/pet/bones/generate"
import { isPetBones, parsePetSkinSelection, resolvePetFigureLook } from "./look"

function settings(patch: Partial<AppSettings> = {}): AppSettings {
  return { installUuid: "install-1", ...patch } as AppSettings
}

describe("resolvePetFigureLook", () => {
  it("is null until the settings name an account to seed from", () => {
    expect(resolvePetFigureLook(null, null)).toBeNull()
    expect(resolvePetFigureLook({} as AppSettings, null)).toBeNull()
  })

  it("seeds the bones from the account and draws the SVG skin by default", () => {
    expect(resolvePetFigureLook(settings(), null)).toEqual({
      bones: generateBones("install-1"),
      selection: { skinId: "svg" },
    })
  })

  it("follows the skin the person picked", () => {
    const look = resolvePetFigureLook(
      settings({
        petSettings: {
          enabled: true,
          motion: "auto",
          skinId: "sprite-v2",
          activeSpritePackId: "p1",
        },
      }),
      null
    )
    expect(look?.selection).toEqual({ skinId: "sprite-v2", packId: "p1" })
  })

  it("lets the pet Agent's binding restyle the bones and choose the skin", () => {
    const look = resolvePetFigureLook(settings(), {
      characterId: "c1",
      updatedAt: "1970-01-01T00:00:00.000Z",
      species: "owl",
      skin: { skinId: "media", packId: "m1" },
    })
    expect(look?.bones.species).toBe("owl")
    expect(look?.bones.rarity).toBe(generateBones("install-1").rarity)
    expect(look?.selection).toEqual({ skinId: "media", packId: "m1" })
  })
})

describe("isPetBones", () => {
  it("accepts generated bones and refuses partial ones", () => {
    expect(isPetBones(generateBones("x"))).toBe(true)
    expect(isPetBones({ species: "cat" })).toBe(false)
    expect(isPetBones(null)).toBe(false)
    expect(isPetBones({ ...generateBones("x"), palette: { primary: "a" } })).toBe(false)
  })
})

describe("parsePetSkinSelection", () => {
  it("keeps each well-formed selection", () => {
    expect(parsePetSkinSelection({ skinId: "svg", extra: 1 })).toEqual({ skinId: "svg" })
    expect(parsePetSkinSelection({ skinId: "live2d", modelId: "m" })).toEqual({
      skinId: "live2d",
      modelId: "m",
    })
    expect(parsePetSkinSelection({ skinId: "sprite-v2", packId: "p" })).toEqual({
      skinId: "sprite-v2",
      packId: "p",
    })
    expect(parsePetSkinSelection({ skinId: "media", packId: "p" })).toEqual({
      skinId: "media",
      packId: "p",
    })
  })

  it("refuses unknown skins, missing ids and oversized ids", () => {
    expect(parsePetSkinSelection({ skinId: "gif" })).toBeNull()
    expect(parsePetSkinSelection({ skinId: "live2d" })).toBeNull()
    expect(parsePetSkinSelection({ skinId: "media", packId: "x".repeat(201) })).toBeNull()
    expect(parsePetSkinSelection("svg")).toBeNull()
  })
})
